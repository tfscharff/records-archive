// Getting records back. The records manager asks for a deposit, one file by its record
// number, or everything a Find deposits search lists; the archive takes hours to bring each
// file back and reports each one as it is ready; one email goes out when every file asked
// for is ready; the files can then be downloaded for 7 days.
//
// Index items
//   retrieval / retrieval#<id>             the request and its files (one deposit, or one file)
//   restore#<object key> / retrieval#<id>  one per file, so a "ready" report finds its requests
//   retrieval-ready#<id> / ready           written once, by whoever sees the last file arrive
//   retrieval / group#<id>                 "get all of these back": the search, the counts and
//                                          what was left out. It holds one ordinary retrieval
//                                          per deposit, each marked with the group's id.
//   group#<id> / retrieval#<id>            one per deposit in a group, so the last one ready
//                                          finds the others with one read
//   retrieval-group-ready#<id> / ready     written once, by whoever sees the group's last deposit ready
//
// A group can hold thousands of files, too many to ask the archive for inside one web
// request. So the service records the group and writes a small job file to
// `_admin/retrieval-jobs/<group id>/<round>.json` in the bucket; the bucket's "object created"
// event wakes the background function, which asks for each file in turn and, if its time
// runs short, writes the next round's job file and stops. A file whose link says `asked:
// false` was not asked for yet; any other link was.

import { everything, holdMatches, matches, recordChange, requireManager, type HoldItem, type Search } from './admin';
import { depositLabel, depositPk, fileLabel, pooled, size, type DepositItem, type FileItem } from './deposits';
import { ApiError, RESTORE_DAYS, type Deps, type Fields, type IndexItem, type Session } from './ports';
import { cleanFileName, cleanSearch, newDepositId, normalizeSeries, parseRecordNumber } from '../shared/code';

type Tier = 'Bulk' | 'Standard';

export interface RetrievalItem extends IndexItem {
  kind: 'retrieval';
  retrievalId: string;
  depositId: string;
  /** The deposit's series and year, or its old code. Requests made before record numbers have `code` instead. */
  label?: string;
  code?: string;
  title: string;
  tier: Tier;
  files: { recordNumber?: string; name: string; key: string; size: number }[];
  bytes: number;
  requestedBy: string;
  requestedAt: string;
  status: 'pending' | 'ready';
  readyAt: string | null;
  /** Set when this retrieval is one deposit of a "get all of these back" request. */
  groupId?: string;
}

/** What a "get all of these back" request left out, and why. */
export interface LeftOut {
  void: { deposits: number; files: number };
  incomplete: { deposits: number; files: number };
  /** Files already asked for and still on their way back, or back and not yet put away again. */
  alreadyAsked: { files: number; bytes: number };
}

export interface RetrievalGroupItem extends IndexItem {
  kind: 'retrieval-group';
  groupId: string;
  /** What the records manager asked for, in words: "Series 220.01". */
  name: string;
  search: Search;
  tier: Tier;
  deposits: number;
  files: number;
  bytes: number;
  leftOut: LeftOut;
  requestedBy: string;
  requestedAt: string;
  status: 'pending' | 'ready';
  readyAt: string | null;
}

export type RetrievalView = Fields<RetrievalItem, 'files' | 'code' | 'label' | 'groupId'> & {
  type: 'one';
  label: string;
  groupId: string | null;
  files: { recordNumber: string; name: string; size: number }[];
  /** When the restored copies are put away again. */
  availableUntil: string | null;
  /** How many of its files are back. */
  filesReady: number;
  /** How many of its files the archive has been asked for so far. */
  filesAsked: number;
};

export type GroupView = Fields<RetrievalGroupItem> & {
  type: 'group';
  filesReady: number;
  filesAsked: number;
  /** The earliest day any of its files is put away again. */
  availableUntil: string | null;
  /** One ordinary retrieval for each deposit, each with its own download links. */
  members: RetrievalView[];
};

export type RetrievalEntry = RetrievalView | GroupView;

/** What "get all of these back" would ask for, shown before anything is asked. */
export interface BulkPlan {
  name: string;
  deposits: number;
  files: number;
  bytes: number;
  leftOut: LeftOut;
  /** Deposits on hold that are included: a hold stops destruction, not getting records back. */
  onHold: number;
  limits: { files: number; bytes: number };
  /** Why the search is too big for one request, in words; null when it is not. */
  tooBig: string | null;
}

const DOWNLOAD_SECONDS = 15 * 60;
const KEEP_MS = RESTORE_DAYS * 24 * 60 * 60 * 1000;
/** How many restore requests the background function has in flight at once. */
const ASK_AT_ONCE = 8;
/** The background function stops taking new files when less than this much time is left. */
const SPARE_MS = 20_000;
/** A group's job is handed on at most this many times before the function gives up and logs it. */
const MAX_ROUNDS = 20;
const JOBS = '_admin/retrieval-jobs/';
const linkPk = (key: string) => `restore#${key}`;
const labelOf = (item: RetrievalItem) => item.label ?? item.code ?? '';

interface Progress {
  ready: number;
  asked: number;
}

function view(item: RetrievalItem, progress: Progress): RetrievalView {
  const { pk: _pk, sk: _sk, kind: _kind, expires: _expires, files, code: _code, label: _label, groupId, ...rest } = item;
  return {
    ...(rest as Fields<RetrievalItem, 'files' | 'code' | 'label' | 'groupId'>),
    type: 'one',
    label: labelOf(item),
    groupId: groupId ?? null,
    files: files.map((f) => ({ recordNumber: f.recordNumber ?? labelOf(item), name: f.name, size: f.size })),
    availableUntil: item.readyAt ? new Date(Date.parse(item.readyAt) + KEEP_MS).toISOString() : null,
    filesReady: progress.ready,
    filesAsked: progress.asked,
  };
}

function count(progress: Map<string, Progress>, link: IndexItem): void {
  const id = String(link.retrievalId);
  const p = progress.get(id) ?? { ready: 0, asked: 0 };
  if (link.asked !== false) p.asked++;
  if (link.status === 'ready') p.ready++;
  progress.set(id, p);
}

/** The deposit and file that hold a record number, or a plain refusal. */
async function fileByNumber(deps: Deps, number: string, depositId?: string): Promise<{ depositId: string; file: FileItem }> {
  const wanted = cleanSearch(number);
  const notFound = new ApiError(404, `No file has the record number ${number.trim()}. Check it, or find the deposit first.`);
  if (!parseRecordNumber(wanted)) {
    throw new ApiError(400, `${number.trim()} is not the record number of one file. A record number looks like 220.01.2025.202612113.`);
  }
  const files = (depositId ? await deps.index.query(depositPk(depositId), 'file#') : await deps.index.scan('file')) as FileItem[];
  const file = files.find((f) => f.recordNumber?.toLowerCase() === wanted);
  if (!file) throw notFound;
  return { depositId: file.pk.replace(/^deposit#/, ''), file };
}

async function retrievalItem(deps: Deps, retrievalId: string): Promise<RetrievalItem> {
  const item = (await deps.index.get('retrieval', `retrieval#${retrievalId}`)) as RetrievalItem | null;
  if (!item) throw new ApiError(404, 'There is no such retrieval request.');
  return item;
}

/** Saves a new retrieval under an id nothing else uses. */
async function saveRetrieval(
  deps: Deps,
  who: Session,
  deposit: DepositItem,
  files: FileItem[],
  tier: Tier,
  groupId?: string,
): Promise<RetrievalItem> {
  const now = deps.clock.now().toISOString();
  for (let attempt = 0; ; attempt++) {
    const retrievalId = newDepositId(deps.clock.now(), () => deps.clock.random());
    const item: RetrievalItem = {
      pk: 'retrieval',
      sk: `retrieval#${retrievalId}`,
      kind: 'retrieval',
      retrievalId,
      depositId: deposit.depositId,
      label: depositLabel(deposit),
      title: deposit.title,
      tier,
      files: files.map((f) => ({ recordNumber: fileLabel(deposit, f), name: f.name, key: f.key, size: f.size })),
      bytes: files.reduce((sum, f) => sum + f.size, 0),
      requestedBy: who.email,
      requestedAt: now,
      status: 'pending',
      readyAt: null,
      ...(groupId ? { groupId } : {}),
    };
    if (await deps.index.putIfAbsent(item)) return item;
    if (attempt >= 9) throw new ApiError(503, 'Could not save the request. Try again.');
  }
}

/** The audit entry for one retrieval, the same whether it was asked for alone or in a group. */
async function recordRequested(deps: Deps, who: Session, item: RetrievalItem): Promise<void> {
  await recordChange(deps, who, 'retrieval.requested', {
    retrievalId: item.retrievalId,
    ...(item.groupId ? { groupId: item.groupId } : {}),
    depositId: item.depositId,
    stem: labelOf(item),
    tier: item.tier,
    files: item.files.map((f) => ({ recordNumber: f.recordNumber ?? labelOf(item), name: f.name })),
    bytes: item.bytes,
  });
}

export async function requestRetrieval(
  deps: Deps,
  who: Session,
  /**
   * A whole deposit (`depositId` alone), one file by its record number (with or without
   * `depositId`), or for a deposit made before record numbers, one file by its name.
   */
  target: { depositId?: string; recordNumber?: string; fileName?: string },
  tier: Tier,
): Promise<{ retrievalId: string; bytes: number }> {
  requireManager(who);
  const byNumber = target.recordNumber?.trim() ? await fileByNumber(deps, target.recordNumber, target.depositId) : null;
  const depositId = byNumber?.depositId ?? target.depositId;
  if (!depositId) throw new ApiError(400, 'Say which records to get back: a record number, or a deposit.');
  const deposit = (await deps.index.get(depositPk(depositId), 'deposit')) as DepositItem | null;
  if (!deposit) throw new ApiError(404, 'There is no such deposit.');
  if (deposit.status !== 'complete') throw new ApiError(409, 'This deposit was never finished, so there is nothing to get back.');

  let files = byNumber ? [byNumber.file] : ((await deps.index.query(deposit.pk, 'file#')) as FileItem[]);
  if (!byNumber && target.fileName !== undefined) {
    const wanted = cleanFileName(target.fileName);
    files = files.filter((f) => f.name === wanted);
    if (files.length === 0) throw new ApiError(404, `This deposit has no file called "${target.fileName}".`);
  }

  const item = await saveRetrieval(deps, who, deposit, files, tier);
  const { retrievalId, bytes } = item;

  // The link is written before the archive is asked, so a report can never arrive first.
  for (const file of files) {
    const link: IndexItem = { pk: linkPk(file.key), sk: `retrieval#${retrievalId}`, kind: 'restore', retrievalId, status: 'pending' };
    await deps.index.put(link);
    const state = await deps.store.requestRestore(file.key, tier, RESTORE_DAYS);
    // A copy that is already back sends no report, so it is marked ready here.
    if (state === 'available') await deps.index.put({ ...link, status: 'ready', readyAt: deps.clock.now().toISOString() });
  }

  await recordRequested(deps, who, item);
  await finishIfReady(deps, retrievalId);
  return { retrievalId, bytes };
}

// ---- getting everything a search lists ------------------------------------------------

/** What a search is called on the page and in the email: "Series 220.01", "Series 220.01, FY2025". */
export function groupName(search: Search): string {
  const parts: string[] = [];
  const number = search.number?.trim();
  if (number) {
    const withYear = /^(.+)\.(\d{4})$/.exec(number);
    if (parseRecordNumber(cleanSearch(number))) parts.push(`Record ${number}`);
    else if (/^rec-/i.test(number)) parts.push(`Code ${number}`);
    else if (withYear && Number(withYear[2]) >= 1900 && Number(withYear[2]) <= 3000) parts.push(`Series ${withYear[1]}, FY${withYear[2]}`);
    else parts.push(`Series ${number}`);
  }
  if (search.department) parts.push(search.department);
  if (search.series) parts.push(`Series ${normalizeSeries(search.series)}`);
  if (search.fy !== undefined) parts.push(`FY${search.fy}`);
  return parts.join(', ') || 'Every deposit';
}

/**
 * The object keys of files already asked for that are still on their way back, or back and
 * not yet put away again. Two reads of the index, whatever the size of the request.
 */
async function busyKeys(deps: Deps): Promise<Set<string>> {
  const [links, retrievals] = await Promise.all([deps.index.scan('restore'), deps.index.scan('retrieval')]);
  const requestedAt = new Map(retrievals.map((r) => [String(r.retrievalId), String(r.requestedAt)]));
  const now = deps.clock.now().getTime();
  const busy = new Set<string>();
  for (const link of links) {
    if (link.asked === false) continue; // written, but the archive was never asked
    const asked = requestedAt.get(String(link.retrievalId));
    if (!asked) continue;
    // A copy is kept 7 days from when it came back. Without that time, the day it was asked
    // for is the earliest it can have come back, so a copy is never wrongly thought gone.
    const since = link.status === 'ready' && typeof link.readyAt === 'string' ? link.readyAt : asked;
    if (Date.parse(since) + KEEP_MS > now) busy.add(link.pk.slice('restore#'.length));
  }
  return busy;
}

interface Chosen {
  deposit: DepositItem;
  files: FileItem[];
}

/** Picks what a search would ask for, and counts what it leaves out. Asks the archive nothing. */
async function choose(deps: Deps, search: Search): Promise<{ plan: BulkPlan; chosen: Chosen[] }> {
  const [all, voids, holds, busy] = await Promise.all([
    everything(deps),
    deps.index.scan('void'),
    deps.index.scan('hold') as Promise<HoldItem[]>,
    busyKeys(deps),
  ]);
  const voided = new Set(voids.map((v) => v.pk));
  const keep = matches(search);
  const leftOut: LeftOut = { void: { deposits: 0, files: 0 }, incomplete: { deposits: 0, files: 0 }, alreadyAsked: { files: 0, bytes: 0 } };
  const chosen: Chosen[] = [];
  let onHold = 0;
  for (const viewed of all) {
    const kept = keep(viewed);
    if (kept === false) continue;
    const { deposit } = viewed;
    // A search for one whole record number means that file alone.
    const files = typeof kept === 'string' ? viewed.files.filter((f) => f.recordNumber === kept) : viewed.files;
    if (voided.has(deposit.pk)) {
      leftOut.void.deposits++;
      leftOut.void.files += files.length;
      continue;
    }
    if (deposit.status !== 'complete') {
      leftOut.incomplete.deposits++;
      leftOut.incomplete.files += files.length;
      continue;
    }
    const wanted = files.filter((f) => {
      if (!busy.has(f.key)) return true;
      leftOut.alreadyAsked.files++;
      leftOut.alreadyAsked.bytes += f.size;
      return false;
    });
    if (wanted.length === 0) continue;
    if (holds.some((h) => holdMatches(h, deposit))) onHold++;
    chosen.push({ deposit, files: wanted });
  }

  const files = chosen.reduce((sum, c) => sum + c.files.length, 0);
  const bytes = chosen.reduce((sum, c) => sum + c.files.reduce((s, f) => s + f.size, 0), 0);
  const limits = { files: deps.config.maxRetrievalFiles, bytes: deps.config.maxRetrievalBytes };
  const over = files > limits.files || bytes > limits.bytes;
  const tooBig = over
    ? `This search finds ${files} files, ${size(bytes)} in all, to get back. One request can ask for at most ${limits.files} files and ${size(limits.bytes)}. ` +
      'Narrow the search, for example to one series and year such as 220.01.2025, and ask for each part in turn.'
    : null;
  return {
    plan: { name: groupName(search), deposits: chosen.length, files, bytes, leftOut, onHold, limits, tooBig },
    chosen,
  };
}

function cleanSearchQuery(search: Search): Search {
  const out: Search = {};
  if (search.number?.trim()) out.number = search.number.trim();
  if (search.department?.trim()) out.department = search.department.trim();
  if (search.series?.trim()) out.series = search.series.trim();
  if (search.fy !== undefined) out.fy = search.fy;
  return out;
}

/** What "get all of these back" would ask for. Nothing is asked for and nothing is saved. */
export async function planBulkRetrieval(deps: Deps, who: Session, search: Search): Promise<BulkPlan> {
  requireManager(who);
  return (await choose(deps, cleanSearchQuery(search))).plan;
}

const jobKey = (groupId: string, round: number) => `${JOBS}${groupId}/${round}.json`;

/** The group and round a job file is for, or null for any other object. */
export function parseJobKey(key: string): { groupId: string; round: number } | null {
  const m = /^_admin\/retrieval-jobs\/(\d{8}T\d{6}Z-[a-z0-9]{4})\/(\d{1,3})\.json$/.exec(key);
  return m ? { groupId: m[1]!, round: Number(m[2]) } : null;
}

async function startJob(deps: Deps, groupId: string, round: number): Promise<void> {
  await deps.store.putText(jobKey(groupId, round), `${JSON.stringify({ groupId, round, at: deps.clock.now().toISOString() })}\n`);
}

/**
 * Asks for everything a search lists, in one request the records manager makes once. It
 * records one retrieval for each deposit under a shared group id and hands the asking to
 * the background function, so a closed page cannot stop it half way.
 *
 * `expected` is what the records manager was shown; if the search now finds something
 * else, nothing is asked for and they are told to look again.
 */
export async function requestBulkRetrieval(
  deps: Deps,
  who: Session,
  search: Search,
  tier: Tier,
  expected: { deposits: number; files: number; bytes: number },
): Promise<{ groupId: string; deposits: number; files: number; bytes: number }> {
  requireManager(who);
  const clean = cleanSearchQuery(search);
  const { plan, chosen } = await choose(deps, clean);
  if (plan.tooBig) throw new ApiError(400, plan.tooBig);
  if (plan.files === 0) {
    throw new ApiError(409, 'There is nothing left to ask for: everything this search finds is void, unfinished, or already asked for.');
  }
  if (plan.deposits !== expected.deposits || plan.files !== expected.files || plan.bytes !== expected.bytes) {
    throw new ApiError(
      409,
      `What this search finds has changed since you looked: it is now ${plan.deposits} deposits and ${plan.files} files. Nothing was asked for. Look at it again before asking.`,
    );
  }

  const now = deps.clock.now().toISOString();
  let group!: RetrievalGroupItem;
  for (let attempt = 0; ; attempt++) {
    const groupId = newDepositId(deps.clock.now(), () => deps.clock.random());
    group = {
      pk: 'retrieval',
      sk: `group#${groupId}`,
      kind: 'retrieval-group',
      groupId,
      name: plan.name,
      search: clean,
      tier,
      deposits: plan.deposits,
      files: plan.files,
      bytes: plan.bytes,
      leftOut: plan.leftOut,
      requestedBy: who.email,
      requestedAt: now,
      status: 'pending',
      readyAt: null,
    };
    if (await deps.index.putIfAbsent(group)) break;
    if (attempt >= 9) throw new ApiError(503, 'Could not save the request. Try again.');
  }
  const { groupId } = group;

  await pooled(chosen, 8, async ({ deposit, files }) => {
    const item = await saveRetrieval(deps, who, deposit, files, tier, groupId);
    await deps.index.put({ pk: `group#${groupId}`, sk: `retrieval#${item.retrievalId}`, kind: 'retrieval-member', groupId, retrievalId: item.retrievalId, status: 'pending' });
    await recordRequested(deps, who, item);
  });
  await recordChange(deps, who, 'retrieval.group.requested', {
    groupId,
    name: plan.name,
    search: clean,
    tier,
    deposits: plan.deposits,
    files: plan.files,
    bytes: plan.bytes,
    leftOut: plan.leftOut,
  });
  await startJob(deps, groupId, 1);
  return { groupId, deposits: plan.deposits, files: plan.files, bytes: plan.bytes };
}

/**
 * The background function's work for one group: asks the archive for every file of the
 * group not yet asked for, a few at a time, while `timeLeft()` allows. What is left (time ran
 * short, or the archive refused a file) is handed to the next round through a new job file.
 * Safe to run twice: a file already asked for is skipped.
 */
export async function runRetrievalJob(
  deps: Deps,
  groupId: string,
  round: number,
  timeLeft: () => number,
): Promise<{ asked: number; left: number }> {
  const group = await deps.index.get('retrieval', `group#${groupId}`);
  if (!group) return { asked: 0, left: 0 };
  const members = await deps.index.query(`group#${groupId}`, 'retrieval#');
  const retrievals = (
    await pooled(members, 16, (m) => deps.index.get('retrieval', `retrieval#${String(m.retrievalId)}`) as Promise<RetrievalItem | null>)
  ).filter((r): r is RetrievalItem => r !== null);

  const files = retrievals.flatMap((retrieval) => retrieval.files.map((file) => ({ retrieval, file })));
  const done = await pooled(files, 16, async ({ retrieval, file }) => {
    const link = await deps.index.get(linkPk(file.key), `retrieval#${retrieval.retrievalId}`);
    return link !== null && link.asked !== false;
  });
  const todo = files.filter((_, i) => !done[i]);

  let asked = 0;
  let left = 0;
  await pooled(todo, ASK_AT_ONCE, async ({ retrieval, file }) => {
    if (timeLeft() < SPARE_MS) {
      left++;
      return;
    }
    const link: IndexItem = {
      pk: linkPk(file.key),
      sk: `retrieval#${retrieval.retrievalId}`,
      kind: 'restore',
      retrievalId: retrieval.retrievalId,
      status: 'pending',
      asked: false,
    };
    try {
      // As for one deposit: the link is written before the archive is asked.
      await deps.index.put(link);
      const state = await deps.store.requestRestore(file.key, retrieval.tier, RESTORE_DAYS);
      await deps.index.put(
        state === 'available' ? { ...link, asked: true, status: 'ready', readyAt: deps.clock.now().toISOString() } : { ...link, asked: true },
      );
      asked++;
    } catch (error) {
      left++;
      console.error('Could not ask for a file to be brought back', groupId, file.key, error);
    }
  });

  for (const retrieval of retrievals) await finishIfReady(deps, retrieval.retrievalId);
  if (left > 0) {
    if (round < MAX_ROUNDS) await startJob(deps, groupId, round + 1);
    else console.error('Gave up asking for the rest of a group', groupId, left);
  }
  return { asked, left };
}

// ---- when files come back ---------------------------------------------------------------

/** Marks a request ready and sends its one email, once every file it asked for is back. */
async function finishIfReady(deps: Deps, retrievalId: string): Promise<void> {
  const item = (await deps.index.get('retrieval', `retrieval#${retrievalId}`)) as RetrievalItem | null;
  if (!item || item.status === 'ready') return;
  for (const file of item.files) {
    const link = await deps.index.get(linkPk(file.key), `retrieval#${retrievalId}`);
    if (link?.status !== 'ready') return;
  }

  const readyAt = deps.clock.now().toISOString();
  const first = await deps.index.putIfAbsent({
    pk: `retrieval-ready#${retrievalId}`,
    sk: 'ready',
    kind: 'audit',
    action: 'retrieval.ready',
    by: 'system',
    at: readyAt,
    detail: { retrievalId, stem: labelOf(item), ...(item.groupId ? { groupId: item.groupId } : {}) },
  });
  if (!first) return;

  await deps.index.put({ ...item, status: 'ready', readyAt });
  // One deposit of a group: the group sends one email when its last deposit is ready.
  if (item.groupId) {
    await groupMemberReady(deps, item.groupId, retrievalId);
    return;
  }
  const until = new Date(Date.parse(readyAt) + KEEP_MS).toISOString().slice(0, 10);
  const link = deps.config.siteUrl ? `${deps.config.siteUrl.replace(/\/$/, '')}/admin.html#retrieval=${retrievalId}` : '';
  const one = item.files.length === 1 ? item.files[0]! : null;
  const what = one ? (one.recordNumber ?? labelOf(item)) : labelOf(item);
  try {
    await deps.mailer.send(
      [item.requestedBy],
      `Ready to download: ${what}`,
      [
        one
          ? `The record you asked for is ready: ${what}, ${one.name}, from "${item.title}".`
          : `The records you asked for are ready: ${item.files.length} files from ${what}, "${item.title}".`,
        ...(one ? [] : ['', ...item.files.map((f) => `  ${f.recordNumber ?? labelOf(item)}  ${f.name}`)]),
        '',
        link ? `Sign in to download them: ${link}` : 'Sign in to the records archive and open Retrievals to download them.',
        '',
        `They can be downloaded until ${until}. After that they are put away again, and you would need to ask for them once more.`,
      ].join('\n'),
    );
  } catch (error) {
    // The request shows as ready on the page whether or not the email could be sent.
    console.error('Could not send the retrieval notice', retrievalId, error);
  }
}

const EMAIL_LINES = 50;

/** Notes one deposit of a group as ready and, when it was the last, sends the group's one email. */
async function groupMemberReady(deps: Deps, groupId: string, retrievalId: string): Promise<void> {
  await deps.index.put({ pk: `group#${groupId}`, sk: `retrieval#${retrievalId}`, kind: 'retrieval-member', groupId, retrievalId, status: 'ready' });
  const members = await deps.index.query(`group#${groupId}`, 'retrieval#');
  if (members.some((m) => m.status !== 'ready')) return;
  const group = (await deps.index.get('retrieval', `group#${groupId}`)) as RetrievalGroupItem | null;
  if (!group || group.status === 'ready') return;

  const readyAt = deps.clock.now().toISOString();
  const first = await deps.index.putIfAbsent({
    pk: `retrieval-group-ready#${groupId}`,
    sk: 'ready',
    kind: 'audit',
    action: 'retrieval.group.ready',
    by: 'system',
    at: readyAt,
    detail: { groupId, name: group.name },
  });
  if (!first) return;
  await deps.index.put({ ...group, status: 'ready', readyAt });

  const items = (await pooled(members, 16, (m) => deps.index.get('retrieval', `retrieval#${String(m.retrievalId)}`) as Promise<RetrievalItem | null>)).filter(
    (r): r is RetrievalItem => r !== null,
  );
  // The deposit that came back first is the first put away again.
  const earliest = Math.min(...items.map((r) => Date.parse(r.readyAt ?? readyAt)));
  const until = new Date(earliest + KEEP_MS).toISOString().slice(0, 10);
  const link = deps.config.siteUrl ? `${deps.config.siteUrl.replace(/\/$/, '')}/admin.html#retrieval=${groupId}` : '';
  const lines = items.slice(0, EMAIL_LINES).map((r) => `  ${labelOf(r)}  ${r.title} (${r.files.length} file${r.files.length === 1 ? '' : 's'})`);
  if (items.length > EMAIL_LINES) lines.push(`  and ${items.length - EMAIL_LINES} more deposits`);
  try {
    await deps.mailer.send(
      [group.requestedBy],
      `Ready to download: ${group.name}`,
      [
        `The records you asked for are ready: ${group.files} files from ${group.deposits} deposits, ${group.name}.`,
        '',
        ...lines,
        '',
        link ? `Sign in to download them: ${link}` : 'Sign in to the records archive and open Get records back to download them.',
        '',
        `They can be downloaded until ${until}. After that they are put away again, and you would need to ask for them once more.`,
      ].join('\n'),
    );
  } catch (error) {
    console.error('Could not send the retrieval notice', groupId, error);
  }
}

/** Called when the archive reports that one object has been brought back. */
export async function onRestoreCompleted(deps: Deps, key: string): Promise<void> {
  const links = await deps.index.query(linkPk(key), 'retrieval#');
  for (const link of links) {
    if (link.status !== 'ready') await deps.index.put({ ...link, status: 'ready', readyAt: deps.clock.now().toISOString() });
    await finishIfReady(deps, String(link.retrievalId));
  }
}

// ---- listing and downloading ----------------------------------------------------------------

export async function getRetrieval(deps: Deps, retrievalId: string): Promise<RetrievalView> {
  const item = await retrievalItem(deps, retrievalId);
  const progress = new Map<string, Progress>();
  for (const file of item.files) {
    const link = await deps.index.get(linkPk(file.key), `retrieval#${retrievalId}`);
    if (link) count(progress, link);
  }
  return view(item, progress.get(retrievalId) ?? { ready: 0, asked: 0 });
}

function groupView(group: RetrievalGroupItem, members: RetrievalView[]): GroupView {
  const { pk: _pk, sk: _sk, kind: _kind, expires: _expires, ...rest } = group;
  const until = members.map((m) => m.availableUntil).filter((u): u is string => u !== null).sort();
  return {
    ...(rest as Fields<RetrievalGroupItem>),
    type: 'group',
    filesReady: members.reduce((sum, m) => sum + m.filesReady, 0),
    filesAsked: members.reduce((sum, m) => sum + m.filesAsked, 0),
    availableUntil: group.status === 'ready' ? (until[0] ?? null) : null,
    members,
  };
}

/**
 * Every retrieval request, newest first. The deposits of a "get all of these back" request
 * are listed inside it, as one thing asked for.
 */
export async function listRetrievals(deps: Deps): Promise<RetrievalEntry[]> {
  const [items, groups, links] = await Promise.all([
    deps.index.scan('retrieval') as Promise<RetrievalItem[]>,
    deps.index.scan('retrieval-group') as Promise<RetrievalGroupItem[]>,
    deps.index.scan('restore'),
  ]);
  const progress = new Map<string, Progress>();
  for (const link of links) count(progress, link);
  const views = items.map((item) => view(item, progress.get(item.retrievalId) ?? { ready: 0, asked: 0 }));
  const entries: RetrievalEntry[] = views.filter((v) => v.groupId === null);
  for (const group of groups) entries.push(groupView(group, views.filter((v) => v.groupId === group.groupId)));
  const idOf = (e: RetrievalEntry) => (e.type === 'group' ? e.groupId : e.retrievalId);
  return entries.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt) || idOf(b).localeCompare(idOf(a)));
}

/** Short-lived download addresses for a request that is ready. */
export async function retrievalDownloads(
  deps: Deps,
  who: Session,
  retrievalId: string,
): Promise<{ recordNumber: string; name: string; url: string }[]> {
  requireManager(who);
  const item = await retrievalItem(deps, retrievalId);
  if (item.status !== 'ready' || !item.readyAt) {
    throw new ApiError(409, 'These files are not ready yet. You will get an email when they are.');
  }
  if (deps.clock.now().getTime() > Date.parse(item.readyAt) + KEEP_MS) {
    throw new ApiError(410, 'These files have been put away again. Ask for them once more.');
  }
  const downloads = [];
  for (const file of item.files) {
    downloads.push({
      recordNumber: file.recordNumber ?? labelOf(item),
      name: file.name,
      url: await deps.store.downloadUrl(file.key, DOWNLOAD_SECONDS),
    });
  }
  return downloads;
}
