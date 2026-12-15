// What the records manager can do: find, hold, void, see what has come due, export,
// load schedules and set passcodes. Nothing here deletes or overwrites a deposited file.
//
// Index items
//   hold / hold#<id>                a hold on a series and year, a series or a department
//   deposit#<id> / void             marks a deposit void
//   audit / audit#<id>              one per change, copied to _admin/audit/ in the bucket
//   schedules / load#<id>           every schedules file ever loaded (the file is in the bucket)
//   schedules / current             which of them is in use

import { setPasscode } from './auth';
import { depositLabel, depositPk, fileLabel, type DepositItem, type FileItem } from './deposits';
import { ApiError, type Deps, type Fields, type IndexItem, type Session } from './ports';
import { cleanSearch, newDepositId, normalizeSeries, parseRecordNumber, recordStem } from '../shared/code';
import { SchedulesSchema, type Schedules } from '../shared/schedules';
import { checkSchedules } from '../tools/check-schedules';

export interface HoldScope {
  /** A series and year, such as '100.06.2018'. */
  stem?: string;
  /** Holds placed before record numbers only: an old shared code such as 'rec-100-06-fy2018'. */
  code?: string;
  series?: string;
  department?: string;
}

export interface HoldItem extends IndexItem {
  kind: 'hold';
  holdId: string;
  scope: HoldScope;
  reason: string;
  placedBy: string;
  placedAt: string;
  liftedBy: string | null;
  liftedAt: string | null;
}

export interface DepositView extends Fields<DepositItem, 'rules' | 'liaisonEmail'> {
  /** The series and year, or for a deposit made before record numbers, its old code. */
  label: string;
  /** True for a deposit made before record numbers: its files have no numbers of their own. */
  oldScheme: boolean;
  files: { recordNumber: string; name: string; size: number; sha256: string | null; status: 'pending' | 'complete' }[];
  /** Find only: the record number that was looked for, when it is one of this deposit's files. */
  match?: string;
  voided: boolean;
  voidReason: string | null;
  onHold: boolean;
  holds: { holdId: string; reason: string }[];
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function requireManager(who: Session): void {
  if (who.role !== 'manager') throw new ApiError(403, 'Only the records manager can do this.');
}

/** A new id that nothing in the index uses yet, written with the item it belongs to. */
async function putNew(deps: Deps, make: (id: string) => IndexItem): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const id = newDepositId(deps.clock.now(), () => deps.clock.random());
    if (await deps.index.putIfAbsent(make(id))) return id;
  }
  throw new ApiError(503, 'Could not save that. Try again.');
}

/**
 * Records a change: one audit item in the index and one copy in the bucket, which holds
 * the whole of what changed so the index can be rebuilt from the bucket alone.
 */
export async function recordChange(deps: Deps, who: Session, action: string, detail: unknown): Promise<void> {
  const at = deps.clock.now().toISOString();
  const entry = { action, by: who.email, at, detail };
  const id = await putNew(deps, (auditId) => ({ pk: 'audit', sk: `audit#${auditId}`, kind: 'audit', auditId, ...entry }));
  await deps.store.putText(`_admin/audit/${id}-${action}.json`, `${JSON.stringify({ auditId: id, ...entry }, null, 2)}\n`);
}

// ---- find ---------------------------------------------------------------------

/** The series and year of any deposit, old or new, in lower case: '100.06.2018'. */
const stemOf = (deposit: DepositItem) => (deposit.stem ?? recordStem(deposit.series, deposit.fiscalYear)).toLowerCase();

export function holdMatches(hold: HoldItem, deposit: DepositItem): boolean {
  if (hold.liftedAt) return false;
  const { stem, code, series, department } = hold.scope;
  return (
    (stem !== undefined && stem.toLowerCase() === stemOf(deposit)) ||
    (code !== undefined && code === deposit.code) ||
    (series !== undefined && series.toLowerCase() === deposit.series.toLowerCase()) ||
    (department !== undefined && department === deposit.department)
  );
}

export interface Viewed {
  deposit: DepositItem;
  files: FileItem[];
}

/** Every deposit with its files: two reads of the index, whatever the number of deposits. */
export async function everything(deps: Deps): Promise<Viewed[]> {
  const [deposits, files] = await Promise.all([
    deps.index.scan('deposit') as Promise<DepositItem[]>,
    deps.index.scan('file') as Promise<FileItem[]>,
  ]);
  const filesOf = new Map<string, FileItem[]>();
  for (const file of files) filesOf.set(file.pk, [...(filesOf.get(file.pk) ?? []), file]);
  return deposits.map((deposit) => ({
    deposit,
    files: (filesOf.get(deposit.pk) ?? []).sort((a, b) => (a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : 0)),
  }));
}

async function views(deps: Deps, keep: (viewed: Viewed) => string | boolean): Promise<DepositView[]> {
  const [all, voids, holds] = await Promise.all([
    everything(deps),
    deps.index.scan('void'),
    deps.index.scan('hold') as Promise<HoldItem[]>,
  ]);
  const voidOf = new Map(voids.map((v) => [v.pk, v]));
  const out: DepositView[] = [];
  for (const viewed of all) {
    const kept = keep(viewed);
    if (kept === false) continue;
    const { deposit, files } = viewed;
    const { pk, sk: _sk, kind: _kind, expires: _expires, rules: _rules, liaisonEmail: _liaison, ...rest } = deposit;
    const fields = rest as Fields<DepositItem, 'rules' | 'liaisonEmail'>;
    const matching = holds.filter((h) => holdMatches(h, deposit));
    out.push({
      ...fields,
      label: depositLabel(deposit),
      oldScheme: deposit.stem === undefined,
      files: files.map((f) => ({ recordNumber: fileLabel(deposit, f), name: f.name, size: f.size, sha256: f.sha256, status: f.status })),
      ...(typeof kept === 'string' ? { match: kept } : {}),
      voided: voidOf.has(pk),
      voidReason: voidOf.has(pk) ? String(voidOf.get(pk)!.reason ?? '') : null,
      onHold: matching.length > 0,
      holds: matching.map((h) => ({ holdId: h.holdId, reason: h.reason })),
    });
  }
  return out;
}

/**
 * Looks deposits up in the index. Nothing in the archive is read or brought back.
 *
 * `number` may be a whole record number (the deposit holding that file, with the file
 * marked), the start of one such as '100.06.2018' or '100.06' (every deposit under it), or
 * an old shared code such as 'rec-100-06-fy2018'. Spaces at either end and capitals do not matter.
 */
export async function find(deps: Deps, q: Search): Promise<DepositView[]> {
  return views(deps, matches(q));
}

/** What Find deposits looks for. Empty parts mean "any". */
export interface Search {
  number?: string;
  department?: string;
  series?: string;
  fy?: number;
}

/**
 * Whether a deposit is one Find would list: false, true, or the record number of the file
 * that was looked for. Shared by Find and by "get all of these back", so both see the same
 * deposits for the same search.
 */
export function matches(q: Search): (viewed: Viewed) => string | boolean {
  const wanted = cleanSearch(q.number);
  const whole = parseRecordNumber(wanted) !== null;
  const series = q.series ? normalizeSeries(q.series).toLowerCase() : undefined;
  return ({ deposit: d, files }) => {
    const others =
      (!q.department || d.department === q.department) &&
      (!series || d.series.toLowerCase() === series) &&
      (q.fy === undefined || d.fiscalYear === q.fy);
    if (!others) return false;
    if (!wanted) return true;
    if (whole) return files.find((f) => f.recordNumber?.toLowerCase() === wanted)?.recordNumber ?? false;
    const stem = stemOf(d);
    return stem === wanted || stem.startsWith(`${wanted}.`) || d.code === wanted;
  };
}

// ---- holds and voids ------------------------------------------------------------

export async function placeHold(deps: Deps, who: Session, scope: HoldScope, reason: string): Promise<string> {
  requireManager(who);
  if (!reason.trim()) throw new ApiError(400, 'Give a reason for the hold.');
  const given = (['stem', 'series', 'department'] as const).filter((k) => scope[k]?.trim());
  if (given.length !== 1 || scope.code !== undefined) {
    throw new ApiError(400, 'A hold is on one thing: a series and year, a series or a department.');
  }

  const clean: HoldScope = {};
  if (scope.stem?.trim()) {
    const stem = cleanSearch(scope.stem);
    if (parseRecordNumber(stem)) {
      throw new ApiError(400, 'That is the record number of one file. A hold is on a whole series and year, such as 100.06.2018: leave off the last part.');
    }
    if (!/^[0-9a-z]+(?:\.[0-9a-z]+)*\.\d{4}$/.test(stem)) {
      throw new ApiError(400, 'Give the series and year as they start each record number, such as 100.06.2018.');
    }
    clean.stem = stem;
  } else if (scope.series?.trim()) {
    clean.series = normalizeSeries(scope.series);
  } else {
    clean.department = scope.department!.trim();
  }

  const at = deps.clock.now().toISOString();
  let hold!: HoldItem;
  const holdId = await putNew(deps, (id) => {
    hold = {
      pk: 'hold',
      sk: `hold#${id}`,
      kind: 'hold',
      holdId: id,
      scope: clean,
      reason: reason.trim(),
      placedBy: who.email,
      placedAt: at,
      liftedBy: null,
      liftedAt: null,
    };
    return hold;
  });
  await recordChange(deps, who, 'hold.placed', holdDetail(hold));
  return holdId;
}

function holdDetail(hold: HoldItem): Fields<HoldItem> {
  const { pk: _pk, sk: _sk, kind: _kind, expires: _expires, ...detail } = hold;
  return detail as Fields<HoldItem>;
}

export async function liftHold(deps: Deps, who: Session, holdId: string): Promise<void> {
  requireManager(who);
  const hold = (await deps.index.get('hold', `hold#${holdId}`)) as HoldItem | null;
  if (!hold) throw new ApiError(404, 'There is no such hold.');
  if (hold.liftedAt) return;
  const lifted: HoldItem = { ...hold, liftedBy: who.email, liftedAt: deps.clock.now().toISOString() };
  await deps.index.put(lifted);
  await recordChange(deps, who, 'hold.lifted', holdDetail(lifted));
}

/** Every hold, newest first, lifted ones included. */
export async function listHolds(deps: Deps): Promise<Fields<HoldItem>[]> {
  const holds = (await deps.index.scan('hold')) as HoldItem[];
  return holds.map(holdDetail).reverse();
}

async function existingDeposit(deps: Deps, depositId: string): Promise<DepositItem> {
  const deposit = (await deps.index.get(depositPk(depositId), 'deposit')) as DepositItem | null;
  if (!deposit) throw new ApiError(404, 'There is no such deposit.');
  return deposit;
}

/** Marks a deposit void. Its files and its entry stay where they are. */
export async function voidDeposit(deps: Deps, who: Session, depositId: string, reason: string): Promise<void> {
  requireManager(who);
  if (!reason.trim()) throw new ApiError(400, 'Give a reason for voiding the deposit.');
  const deposit = await existingDeposit(deps, depositId);
  const detail = { depositId, stem: depositLabel(deposit), reason: reason.trim(), by: who.email, at: deps.clock.now().toISOString() };
  const first = await deps.index.putIfAbsent({ pk: deposit.pk, sk: 'void', kind: 'void', ...detail });
  if (!first) throw new ApiError(409, 'This deposit is already void.');
  await recordChange(deps, who, 'deposit.voided', detail);
}

export async function setDispositionDate(
  deps: Deps,
  who: Session,
  depositId: string,
  date: string | 'permanent',
): Promise<void> {
  requireManager(who);
  const real = ISO_DATE.test(date) && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
  if (date !== 'permanent' && !real) throw new ApiError(400, 'Give a real date, like 2030-06-30, or "permanent".');
  const deposit = await existingDeposit(deps, depositId);
  const was = deposit.dispositionDate;
  await deps.index.put({ ...deposit, dispositionDate: date });
  await recordChange(deps, who, 'deposit.disposition', { depositId, stem: depositLabel(deposit), was, now: date });
}

// ---- come due and export ----------------------------------------------------------

/** Complete deposits whose date has passed and that are neither void nor on hold. */
export async function comeDue(deps: Deps, asOf: Date): Promise<DepositView[]> {
  const today = asOf.toISOString().slice(0, 10);
  const candidates = await views(
    deps,
    ({ deposit: d }) => d.status === 'complete' && d.dispositionDate !== null && ISO_DATE.test(d.dispositionDate) && d.dispositionDate < today,
  );
  return candidates.filter((d) => !d.voided && !d.onHold);
}

function cell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  // A spreadsheet would run a cell that starts like a formula.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

type ExportFile = DepositView['files'][number] | null;

// One row for each file. A deposit with no files listed still gets one row, with the file columns empty.
const COLUMNS: [string, (d: DepositView, f: ExportFile) => unknown][] = [
  ['record_number', (_d, f) => f?.recordNumber],
  ['file_name', (_d, f) => f?.name],
  ['file_bytes', (_d, f) => f?.size],
  ['file_sha256', (_d, f) => f?.sha256],
  ['series_and_year', (d) => d.label],
  ['deposit_id', (d) => d.depositId],
  ['status', (d) => (d.voided ? 'void' : d.status)],
  ['department', (d) => d.department],
  ['division', (d) => d.division],
  ['series_number', (d) => d.series],
  ['series_name', (d) => d.seriesName],
  ['fiscal_year', (d) => d.fiscalYear],
  ['year_is', (d) => (d.yearKind === 'event' ? 'year of the event' : 'year of the records')],
  ['title', (d) => d.title],
  ['records_from', (d) => d.dateFrom],
  ['records_to', (d) => d.dateTo],
  ['note', (d) => d.note],
  ['deposited_by', (d) => d.uploader.name],
  ['deposited_by_email', (d) => d.uploader.email],
  ['identity_verified', (d) => (d.uploader.verified ? 'yes' : 'no')],
  ['deposited_at', (d) => d.completedAt ?? d.openedAt],
  ['file_count', (d) => d.fileCount],
  ['total_bytes', (d) => d.totalBytes],
  ['official_holder', (d) => d.officialHolder],
  ['retention_active', (d) => d.retention.active],
  ['retention_inactive', (d) => d.retention.inactive],
  ['retention_total', (d) => d.retention.total],
  ['disposition', (d) => d.disposition],
  ['disposition_date', (d) => d.dispositionDate ?? 'to be set by the records manager'],
  ['on_hold', (d) => (d.onHold ? d.holds.map((h) => h.reason).join('; ') : '')],
  ['void_reason', (d) => d.voidReason],
  ['schedules_version', (d) => d.schedulesVersion],
];

/** The whole index, or only what has come due, as a spreadsheet file (CSV) with one row per file. */
export async function exportCsv(deps: Deps, which: 'index' | 'due'): Promise<string> {
  const deposits = which === 'due' ? await comeDue(deps, deps.clock.now()) : await views(deps, () => true);
  const lines = [COLUMNS.map(([name]) => name).join(',')];
  for (const deposit of deposits) {
    for (const file of deposit.files.length > 0 ? deposit.files : [null]) {
      lines.push(COLUMNS.map(([, read]) => cell(read(deposit, file))).join(','));
    }
  }
  return `﻿${lines.join('\r\n')}\r\n`;
}

// ---- schedules ----------------------------------------------------------------------

/** How much a schedules file held: series, departments, and department lines (one per series a department uses). */
export interface SchedulesCounts {
  series: number;
  departments: number;
  lines: number;
}

/** The schedules in use, read from the bucket. */
export async function currentSchedules(deps: Pick<Deps, 'store' | 'index'>): Promise<Schedules> {
  const pointer = await deps.index.get('schedules', 'current');
  const text = pointer ? await deps.store.getText(String(pointer.key)) : null;
  if (!text) {
    throw new ApiError(503, 'The records schedules have not been loaded yet. Ask the records manager.');
  }
  return SchedulesSchema.parse(JSON.parse(text));
}

/**
 * Checks a schedules file and, if it has no errors, makes it the one in use. Earlier
 * files are kept. Deposits already made keep the values they were made with.
 */
export async function loadSchedules(
  deps: Deps,
  who: Session,
  json: string,
): Promise<{ errors: string[]; warnings: string[]; counts?: SchedulesCounts }> {
  requireManager(who);
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { errors: ['The file is not a schedules file: it could not be read as JSON.'], warnings: [] };
  }
  const parsed = SchedulesSchema.safeParse(raw);
  if (!parsed.success) {
    const errors = parsed.error.issues.slice(0, 20).map((i) => `${i.path.join('.') || 'file'}: ${i.message}`);
    return { errors, warnings: [] };
  }
  const result = checkSchedules(parsed.data);
  if (result.errors.length > 0) return result;

  const schedules = parsed.data;
  const counts: SchedulesCounts = {
    series: schedules.series.length,
    departments: schedules.departments.length,
    lines: schedules.departments.reduce((sum, d) => sum + d.lines.length, 0),
  };
  const at = deps.clock.now().toISOString();
  let key = '';
  const loadId = await putNew(deps, (id) => {
    key = `_admin/schedules/${id}.json`;
    return { pk: 'schedules', sk: `load#${id}`, kind: 'schedules', loadId: id, key, version: schedules.version, by: who.email, at };
  });
  await deps.store.putText(key, `${JSON.stringify(schedules, null, 2)}\n`);
  await deps.index.put({ pk: 'schedules', sk: 'current', kind: 'schedules', loadId, key, version: schedules.version, by: who.email, at });
  await recordChange(deps, who, 'schedules.loaded', {
    loadId,
    key,
    version: schedules.version,
    ...counts,
    warnings: result.warnings.length,
  });
  return { ...result, counts };
}

// ---- passcodes ------------------------------------------------------------------------

export async function changePasscode(
  deps: Deps,
  who: Session,
  department: string | 'manager',
  passcode: string,
): Promise<void> {
  await setPasscode(deps, who, department, passcode);
  await recordChange(deps, who, 'passcode.set', { department });
}
