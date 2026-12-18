// Deposits: open one, hand out part addresses, complete each file, complete the deposit.
//
// Index items
//   deposit#<id> / deposit      the deposit, 'incomplete' until its manifest is written
//   deposit#<id> / file#<n>     one per file, so files completing together never clash
//   deposit#<id> / done         written once, by whoever completes the deposit first
//   deposit#<id> / void         written by the records manager (see admin.ts)
//   counter#<day> / files       the running count of files numbered that day (see code.ts)
//
// Every file gets its own record number when the deposit is opened. The whole block of
// numbers is taken from the day's count in one atomic step, so two people depositing at
// the same moment never share a number. A deposit that is never finished keeps its numbers
// unused: that leaves a gap in the day's numbers, which is accepted.
//
// Deposits made before record numbers existed have a shared `code` and no `stem`, and their
// files no `recordNumber`. They are shown with that code and are never renumbered.
//
// Everything a deposit records about its series comes from the department's own line.

import { cleanFileName, countFor, fileKey, manifestKey, newDepositId, recordNumber, recordStem, uploadDay } from '../shared/code';
import { fiscalYearOf, fiscalYearRange } from '../shared/fiscal';
import { dispositionDate, isYearBased, transferable } from '../shared/period';
import type { Rule } from '../shared/rules';
import { findDepartment, findLine } from '../shared/schedules';
import { noticeAddresses } from './managers';
import { ApiError, PART_SIZE, type Deps, type IndexItem, type Part, type Session } from './ports';

export interface OpenDepositInput {
  department: string;
  series: string;
  year: number;
  yearKind: 'records' | 'event';
  eventYear?: number;
  title: string;
  dateFrom?: string;
  dateTo?: string;
  note?: string;
  files: { name: string; size: number }[];
}

export interface OpenDepositResult {
  depositId: string;
  /** The series and year every file's number starts with, such as '100.06.2018'. */
  stem: string;
  partSize: number;
  dispositionDate: string | null;
  files: { fileId: string; name: string; recordNumber: string }[];
}

export interface CompleteDepositResult {
  stem: string;
  files: { name: string; recordNumber: string }[];
  noticeSent: boolean;
}

export interface DepositItem extends IndexItem {
  kind: 'deposit';
  depositId: string;
  /** The series and year, such as '100.06.2018'. Missing on deposits made before record numbers. */
  stem?: string;
  /** Deposits made before record numbers only: the shared code, such as 'rec-100-06-fy2018'. */
  code?: string;
  status: 'incomplete' | 'complete';
  department: string;
  division: string;
  liaisonEmail: string;
  series: string;
  seriesName: string;
  functionNumber: string;
  functionName: string;
  officialHolder: string;
  authorityEvent: string;
  fiscalYear: number;
  yearKind: 'records' | 'event';
  eventYear: number | null;
  title: string;
  dateFrom: string | null;
  dateTo: string | null;
  note: string;
  uploader: { name: string; email: string; verified: boolean };
  openedAt: string;
  completedAt: string | null;
  mailedAt: string | null;
  fileCount: number;
  totalBytes: number;
  disposition: string;
  /** An ISO date, 'permanent', or null when the records manager has to set it. */
  dispositionDate: string | null;
  retention: { active: string; inactive: string; total: string };
  rules: { active: Rule; inactive: Rule; total: Rule };
  schedulesVersion: string;
}

export interface FileItem extends IndexItem {
  kind: 'file';
  fileId: string;
  /** Missing on files of deposits made before record numbers. */
  recordNumber?: string;
  name: string;
  size: number;
  key: string;
  uploadId: string;
  status: 'pending' | 'complete';
  sha256: string | null;
}

const DEPOSIT_ID = /^\d{8}T\d{6}Z-[a-z0-9]{4}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PARTS = 10000;
const URLS_PER_CALL = 10;
const CLAIM_STALE_MS = 10 * 60 * 1000;
const NOT_YOURS = 'You cannot use this deposit.';

export const depositPk = (depositId: string) => `deposit#${depositId}`;

/** What a deposit is shown as: its series and year, or the old shared code it was made with. */
export const depositLabel = (deposit: DepositItem): string => deposit.stem ?? deposit.code ?? recordStem(deposit.series, deposit.fiscalYear);

/** A file's record number, or for a file deposited before record numbers, the old code of its deposit. */
export const fileLabel = (deposit: DepositItem, file: FileItem): string => file.recordNumber ?? depositLabel(deposit);

/**
 * Takes `count` record numbers for one deposit from the running count, in one atomic step.
 * Numbers taken and never used (a deposit that is not finished) are simply skipped.
 */
async function reserveNumbers(deps: Deps, stem: string, count: number): Promise<string[]> {
  const day = uploadDay(deps.clock.now(), deps.config.timeZone);
  const last = await deps.index.reserve(`counter#${countFor(day, stem)}`, 'files', count);
  return Array.from({ length: count }, (_, i) => recordNumber(stem, day, last - count + 1 + i));
}

/** A number of bytes in words, such as "1.5 GB". */
export function size(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/** Runs `work` on every item, at most `limit` at a time. */
export async function pooled<T, R>(items: T[], limit: number, work: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i]!, i);
    }
  });
  await Promise.all(runners);
  return results;
}

export function currentFiscalYear(deps: Deps): number {
  return fiscalYearOf(deps.clock.now(), deps.config.fiscalYearStartMonth);
}

/** Whether this person may deposit for the department: a records manager, or staff not held to others. */
export function mayUseDepartment(who: Session, department: string): boolean {
  if (who.role === 'manager') return true;
  if (who.department !== undefined) return who.department === department;
  return who.departments === undefined || who.departments.includes(department);
}

/** Refuses a staff session that is fixed to another department, or to a list without this one. */
export function requireDepartment(who: Session, department: string): void {
  if (!mayUseDepartment(who, department)) throw new ApiError(403, 'You are signed in for a different department.');
}

export async function openDeposit(deps: Deps, who: Session, input: OpenDepositInput): Promise<OpenDepositResult> {
  requireDepartment(who, input.department);
  const { config } = deps;
  const schedules = await deps.schedules();
  const department = findDepartment(schedules, input.department);
  const line = department && findLine(schedules, input.department, input.series);
  if (!department || !line) {
    throw new ApiError(400, `Series ${input.series} is not on the list for ${input.department}.`);
  }
  if (!transferable(line.rules.active, line.rules.inactive)) {
    throw new ApiError(400, `Series ${line.number} (${line.name}) is not moved to storage, so it cannot be deposited.`);
  }

  const currentFy = currentFiscalYear(deps);
  const goodYear = (y: unknown) => Number.isInteger(y) && (y as number) >= 1900 && (y as number) <= currentFy;
  if (!goodYear(input.year)) {
    throw new ApiError(400, `The fiscal year must be a year up to ${currentFy}, the current fiscal year.`);
  }
  const expectedKind = isYearBased(line.rules.active) ? 'records' : 'event';
  if (input.yearKind !== expectedKind) {
    throw new ApiError(
      400,
      expectedKind === 'records'
        ? 'For this series, give the fiscal year the records are from.'
        : 'For this series, give the fiscal year in which the event happened.',
    );
  }
  if (input.eventYear !== undefined && !goodYear(input.eventYear)) {
    throw new ApiError(400, `The event year must be a year up to ${currentFy}, the current fiscal year.`);
  }
  for (const date of [input.dateFrom, input.dateTo]) {
    if (date !== undefined && (!ISO_DATE.test(date) || Number.isNaN(Date.parse(date)))) {
      throw new ApiError(400, 'The dates of the records must be real dates.');
    }
  }
  if (input.dateFrom && input.dateTo && input.dateFrom > input.dateTo) {
    throw new ApiError(400, 'The first date of the records is after the last date.');
  }
  if (!input.title.trim()) throw new ApiError(400, 'Give the deposit a title.');

  if (input.files.length === 0) throw new ApiError(400, 'Add at least one file.');
  if (input.files.length > config.maxFiles) {
    throw new ApiError(
      400,
      `A deposit can hold at most ${config.maxFiles} file${config.maxFiles === 1 ? '' : 's'}. Put the files in a zip file, or make more than one deposit.`,
    );
  }
  // Two files may have the same name: each is stored under its own record number.
  let totalBytes = 0;
  const files = input.files.map((file) => {
    const name = cleanFileName(file.name);
    if (!Number.isInteger(file.size) || file.size <= 0) throw new ApiError(400, `The file "${file.name}" is empty.`);
    if (file.size > config.maxFileBytes || file.size > PART_SIZE * MAX_PARTS) {
      throw new ApiError(400, `The file "${file.name}" is larger than the limit of ${size(config.maxFileBytes)} for one file.`);
    }
    totalBytes += file.size;
    return { name, size: file.size };
  });
  if (totalBytes > config.maxDepositBytes) {
    throw new ApiError(
      400,
      `The files together are ${size(totalBytes)}, over the limit of ${size(config.maxDepositBytes)} for one deposit. Make more than one deposit.`,
    );
  }

  const stem = recordStem(line.number, input.year);
  const eventYear = input.yearKind === 'event' ? input.year : (input.eventYear ?? null);
  const item: DepositItem = {
    pk: '',
    sk: 'deposit',
    kind: 'deposit',
    depositId: '',
    stem,
    status: 'incomplete',
    department: department.name,
    division: department.division,
    liaisonEmail: department.liaisonEmail,
    series: line.number,
    seriesName: line.name,
    functionNumber: line.functionNumber,
    functionName: line.functionName,
    officialHolder: line.officialHolder,
    authorityEvent: line.authorityEvent,
    fiscalYear: input.year,
    yearKind: input.yearKind,
    eventYear,
    title: input.title.trim(),
    dateFrom: input.dateFrom ?? null,
    dateTo: input.dateTo ?? null,
    note: (input.note ?? '').trim(),
    uploader: { name: who.name, email: who.email, verified: who.verified },
    openedAt: deps.clock.now().toISOString(),
    completedAt: null,
    mailedAt: null,
    fileCount: files.length,
    totalBytes,
    disposition: line.disposition,
    dispositionDate: dispositionDate(
      line.rules.total,
      {
        recordsFy: input.yearKind === 'records' ? input.year : undefined,
        eventFy: eventYear ?? undefined,
      },
      config.fiscalYearStartMonth,
    ),
    retention: { active: line.active, inactive: line.inactive, total: line.total },
    rules: line.rules,
    schedulesVersion: schedules.version,
  };

  // A new id until one is free: two deposits opened in the same second never share a folder.
  let depositId = '';
  for (let attempt = 0; ; attempt++) {
    depositId = newDepositId(deps.clock.now(), () => deps.clock.random());
    item.pk = depositPk(depositId);
    item.depositId = depositId;
    if (await deps.index.putIfAbsent(item)) break;
    if (attempt >= 9) throw new ApiError(503, 'Could not open the deposit. Try again.');
  }

  const numbers = await reserveNumbers(deps, stem, files.length);
  const opened = await pooled(files, 16, async (file, i) => {
    const fileId = `f${String(i + 1).padStart(3, '0')}`;
    const number = numbers[i]!;
    const key = fileKey(stem, depositId, number, file.name);
    const uploadId = await deps.store.startUpload(key, 'DEEP_ARCHIVE');
    const fileItem: FileItem = {
      pk: depositPk(depositId),
      sk: `file#${fileId}`,
      kind: 'file',
      fileId,
      recordNumber: number,
      name: file.name,
      size: file.size,
      key,
      uploadId,
      status: 'pending',
      sha256: null,
    };
    await deps.index.put(fileItem);
    return { fileId, name: file.name, recordNumber: number };
  });

  return { depositId, stem, partSize: PART_SIZE, dispositionDate: item.dispositionDate, files: opened };
}

/**
 * The deposit, if this person may work on it. A deposit that does not exist and one
 * that belongs to someone else are refused in the same words.
 */
async function ownDeposit(deps: Deps, who: Session, depositId: string): Promise<DepositItem> {
  const item = DEPOSIT_ID.test(depositId) ? await deps.index.get(depositPk(depositId), 'deposit') : null;
  const deposit = item as DepositItem | null;
  const allowed =
    deposit !== null &&
    (who.role === 'manager' || (deposit.uploader.email === who.email && mayUseDepartment(who, deposit.department)));
  if (!allowed) throw new ApiError(403, NOT_YOURS);
  return deposit;
}

async function ownFile(deps: Deps, deposit: DepositItem, fileId: string): Promise<FileItem> {
  const file = /^f\d{3}$/.test(fileId) ? await deps.index.get(deposit.pk, `file#${fileId}`) : null;
  if (!file) throw new ApiError(400, 'That file is not part of this deposit.');
  return file as FileItem;
}

const partCount = (file: FileItem) => Math.max(1, Math.ceil(file.size / PART_SIZE));

export async function partUrls(
  deps: Deps,
  who: Session,
  depositId: string,
  fileId: string,
  partNumbers: number[],
  checksums: Record<number, string> = {},
): Promise<Record<number, string>> {
  const deposit = await ownDeposit(deps, who, depositId);
  if (deposit.status !== 'incomplete') throw new ApiError(409, 'This deposit is already complete.');
  const file = await ownFile(deps, deposit, fileId);
  if (file.status !== 'pending') throw new ApiError(409, 'This file has already been sent.');
  if (partNumbers.length === 0 || partNumbers.length > URLS_PER_CALL) {
    throw new ApiError(400, `Ask for between 1 and ${URLS_PER_CALL} parts at a time.`);
  }
  const count = partCount(file);
  for (const n of partNumbers) {
    if (!Number.isInteger(n) || n < 1 || n > count) throw new ApiError(400, `This file has no part ${n}.`);
    if (!checksums[n]) throw new ApiError(400, `Part ${n} has no checksum.`);
  }
  return deps.store.partUrls(file.key, file.uploadId, partNumbers, checksums);
}

export async function completeFile(
  deps: Deps,
  who: Session,
  depositId: string,
  fileId: string,
  parts: Part[],
  sha256: string,
): Promise<void> {
  const deposit = await ownDeposit(deps, who, depositId);
  const file = await ownFile(deps, deposit, fileId);
  if (file.status === 'complete') return;
  if (!SHA256.test(sha256)) throw new ApiError(400, 'The checksum of the file is not valid.');
  const count = partCount(file);
  const inOrder = parts.length === count && parts.every((part, i) => part.n === i + 1 && part.etag && part.checksum);
  if (!inOrder) throw new ApiError(400, `Every part of the file must be sent first: it has ${count}.`);

  await deps.store.finishUpload(file.key, file.uploadId, parts);
  await deps.index.put({ ...file, status: 'complete', sha256 });
}

function manifestOf(deps: Deps, deposit: DepositItem, files: FileItem[], completedAt: string) {
  return {
    manifestVersion: 2,
    college: deps.config.college,
    recordStem: depositLabel(deposit),
    depositId: deposit.depositId,
    series: {
      number: deposit.series,
      name: deposit.seriesName,
      functionNumber: deposit.functionNumber,
      functionName: deposit.functionName,
    },
    department: deposit.department,
    division: deposit.division,
    officialHolder: deposit.officialHolder,
    fiscalYear: deposit.fiscalYear,
    fiscalYearDates: fiscalYearRange(deposit.fiscalYear, deps.config.fiscalYearStartMonth),
    yearKind: deposit.yearKind,
    eventYear: deposit.eventYear,
    title: deposit.title,
    dateFrom: deposit.dateFrom,
    dateTo: deposit.dateTo,
    note: deposit.note,
    uploader: deposit.uploader,
    openedAt: deposit.openedAt,
    completedAt,
    files: files.map((f) => ({ recordNumber: fileLabel(deposit, f), name: f.name, size: f.size, sha256: f.sha256, key: f.key })),
    disposition: { method: deposit.disposition, date: deposit.dispositionDate },
    retention: deposit.retention,
    authorityEvent: deposit.authorityEvent,
    schedulesVersion: deposit.schedulesVersion,
  };
}

function noticeText(deps: Deps, deposit: DepositItem, files: FileItem[]): string {
  const range = fiscalYearRange(deposit.fiscalYear, deps.config.fiscalYearStartMonth);
  const due =
    deposit.dispositionDate === 'permanent'
      ? 'Kept permanently'
      : deposit.dispositionDate
        ? `${deposit.disposition}, after ${deposit.dispositionDate}`
        : `${deposit.disposition}; the date will be set by the records manager`;
  const lines = [
    `These records are now in ${deps.config.college}'s archive storage. You do not need to do anything.`,
    '',
    `Deposit:       ${deposit.depositId}`,
    `Title:         ${deposit.title}`,
    `Department:    ${deposit.department}`,
    `Series:        ${deposit.series} ${deposit.seriesName}`,
    `${deposit.yearKind === 'event' ? 'Event year:   ' : 'Records from: '} FY${deposit.fiscalYear} (${range.start} to ${range.end})`,
    `Deposited by:  ${deposit.uploader.name} <${deposit.uploader.email}>${deposit.uploader.verified ? '' : ' (not verified)'}`,
    `What happens:  ${due}`,
    '',
    `Files (${files.length}, ${size(deposit.totalBytes)} in all), each with its own record number:`,
    ...files.map((f) => `  ${fileLabel(deposit, f)}  ${f.name}  (${size(f.size)})`),
    '',
    'To get any of these records back, ask the records manager and quote its record number.',
  ];
  return lines.join('\n');
}

export async function completeDeposit(
  deps: Deps,
  who: Session,
  depositId: string,
): Promise<CompleteDepositResult> {
  let deposit = await ownDeposit(deps, who, depositId);
  const files = (await deps.index.query(deposit.pk, 'file#')) as FileItem[];
  const result = (): CompleteDepositResult => ({
    stem: depositLabel(deposit),
    files: files.map((f) => ({ name: f.name, recordNumber: fileLabel(deposit, f) })),
    noticeSent: deposit.mailedAt !== null,
  });
  if (deposit.status === 'complete' && deposit.mailedAt) return result();

  const waiting = files.filter((f) => f.status !== 'complete').length;
  if (files.length !== deposit.fileCount || waiting > 0) {
    throw new ApiError(409, `${waiting || 'Some'} of the files have not finished sending yet.`);
  }

  // Only one caller completes a deposit. A second caller finds the claim and does nothing,
  // unless the claim is old enough that the first must have been cut off part way.
  const now = deps.clock.now();
  const claim: IndexItem = {
    pk: deposit.pk,
    sk: 'done',
    kind: 'audit',
    action: 'deposit.completed',
    by: who.email,
    at: now.toISOString(),
    detail: { depositId, stem: depositLabel(deposit) },
  };
  if (!(await deps.index.putIfAbsent(claim))) {
    const existing = await deps.index.get(deposit.pk, 'done');
    const age = existing ? now.getTime() - Date.parse(String(existing.at)) : Infinity;
    if (age < CLAIM_STALE_MS) return result();
    await deps.index.put({ ...claim, firstAt: existing?.firstAt ?? existing?.at });
    deposit = await ownDeposit(deps, who, depositId);
    if (deposit.status === 'complete' && deposit.mailedAt) return result();
  }

  const key = manifestKey(depositLabel(deposit), depositId);
  if (deposit.status !== 'complete') {
    const completedAt = now.toISOString();
    if (!(await deps.store.exists(key))) {
      await deps.store.putText(key, `${JSON.stringify(manifestOf(deps, deposit, files, completedAt), null, 2)}\n`);
    }
    deposit = { ...deposit, status: 'complete', completedAt };
    await deps.index.put(deposit);
  }

  // The files are safe at this point. A notice that cannot be sent does not undo that.
  let others: string[] = [];
  try {
    others = await noticeAddresses(deps);
  } catch (error) {
    console.error('Could not read the list of addresses for deposit notices', depositId, error);
  }
  const to = new Map<string, string>();
  for (const address of [deposit.uploader.email, deposit.liaisonEmail, ...others]) {
    const trimmed = address.trim();
    if (trimmed.includes('@') && !to.has(trimmed.toLowerCase())) to.set(trimmed.toLowerCase(), trimmed);
  }
  if (await sendNotice(deps, [...to.values()], `Records deposited: ${depositLabel(deposit)} (${deposit.department})`, noticeText(deps, deposit, files))) {
    deposit = { ...deposit, mailedAt: deps.clock.now().toISOString() };
    await deps.index.put(deposit);
  }
  return result();
}

/**
 * Sends one message to every address. If that fails (the email service refuses the whole
 * message when it refuses any one address), sends to each address on its own, so one address
 * that cannot be reached never stops the others. True when anyone got it.
 */
async function sendNotice(deps: Deps, to: string[], subject: string, text: string): Promise<boolean> {
  try {
    await deps.mailer.send(to, subject, text);
    return true;
  } catch (error) {
    if (to.length < 2) {
      console.error('Could not send the deposit notice', error);
      return false;
    }
  }
  let sent = false;
  for (const address of to) {
    try {
      await deps.mailer.send([address], subject, text);
      sent = true;
    } catch (error) {
      console.error('Could not send the deposit notice to one address', error);
    }
  }
  return sent;
}

/** series -> fiscal year -> how many complete deposits, not void, this department has made. */
export async function depositSummary(deps: Deps, department: string): Promise<Record<string, Record<number, number>>> {
  const [deposits, voids] = await Promise.all([deps.index.scan('deposit'), deps.index.scan('void')]);
  const voided = new Set(voids.map((v) => v.pk));
  const summary: Record<string, Record<number, number>> = {};
  for (const item of deposits as DepositItem[]) {
    if (item.department !== department || item.status !== 'complete' || voided.has(item.pk)) continue;
    const years = (summary[item.series] ??= {});
    years[item.fiscalYear] = (years[item.fiscalYear] ?? 0) + 1;
  }
  return summary;
}
