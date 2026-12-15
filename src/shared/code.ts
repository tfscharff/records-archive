// Record numbers, deposit ids and where each object is stored.
//
// Every file gets its own record number:
//
//   100.06.2018.202612113
//   |      |    |       |
//   |      |    |       the running number: files numbered that day, plus 1
//   |      |    the date it was sent, in the college's own time zone
//   |      the fiscal year the deposit is for
//   series 100-06, with each '-' turned into '.'
//
// The first three parts are the "stem" (100.06.2018), shared by every file of that
// series and year. Objects are stored as
//
//   100.06.2018/<deposit-id>/100.06.2018.202612113/<file name>
//   100.06.2018/<deposit-id>/manifest.json
//
// so the bucket explains itself without the index, and nothing is ever written over
// something else: every file has its own folder, named by a number no other file has.
//
// Deposits made before record numbers existed carry a shared code such as
// 'rec-100-06-fy2018' instead, and their files sit under 'rec-100-06-fy2018/<id>/files/'.
// They are shown with that code as stored and are not moved or renumbered.

const STEM = /^[0-9a-z]+(?:\.[0-9a-z]+)*$/i;
const NUMBER = /^([0-9a-z]+(?:\.[0-9a-z]+)*\.\d{4})\.(\d{8})(\d+)$/i;
const MAX_NAME = 200;

/** A series number with stray spaces removed: '100- 09' becomes '100-09'. */
export function normalizeSeries(raw: string): string {
  return String(raw ?? '').replace(/\s+/g, '');
}

/** The series part of a record number: '100- 06' becomes '100.06'. */
export function seriesStem(series: string): string {
  return normalizeSeries(series).replace(/-/g, '.');
}

/**
 * Whether a series number can be used in a record number: once spaces are removed and each
 * '-' is turned into '.', only letters, digits and single dots between them may be left.
 */
export function isValidSeries(series: string): boolean {
  return STEM.test(seriesStem(series));
}

/** The part of a record number shared by every file of one series and fiscal year: '100.06.2018'. */
export function recordStem(series: string, fiscalYear: number): string {
  return `${seriesStem(series)}.${fiscalYear}`;
}

/** Whether a time zone name, such as 'America/New_York', is one this system knows. */
export function isTimeZone(name: string): boolean {
  if (!name) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The date in the college's own time zone, as YYYYMMDD: the day a file was sent. */
export function uploadDay(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}${part('month')}${part('day')}`;
}

/**
 * Which running count a file's number comes from. The rule today: one count per day across
 * the whole archive, so the first file sent on a day is 1, whatever its series. To count
 * within each series and year instead, return `${day}#${stem}` here; nothing else changes.
 */
export function countFor(day: string, _stem: string): string {
  return day;
}

export function recordNumber(stem: string, day: string, n: number): string {
  return `${stem}.${day}${n}`;
}

/** The parts of a whole record number, or null if the text is not one. */
export function parseRecordNumber(text: string): { stem: string; day: string; n: number } | null {
  const m = NUMBER.exec(String(text ?? '').trim());
  if (!m || /^0/.test(m[3]!)) return null;
  return { stem: m[1]!, day: m[2]!, n: Number(m[3]) };
}

/** What a person typed or pasted into a search box, ready to compare: no spaces at either end, lower case. */
export function cleanSearch(text: string | undefined): string {
  return String(text ?? '').trim().toLowerCase();
}

/** The UTC time and a short random suffix, for example '20261211T153000Z-k3f9'. */
export function newDepositId(now: Date, random: () => string): string {
  const stamp = now
    .toISOString()
    .replace(/\.\d+Z$/, 'Z')
    .replace(/[-:]/g, '');
  return `${stamp}-${random()}`;
}

/**
 * A file name that is safe as the last part of an object key: letters, digits,
 * spaces and . _ - ( ) only, no path separators, no '..', at most 200 characters.
 */
export function cleanFileName(name: string): string {
  let n = String(name ?? '').normalize('NFC');
  n = n.replace(/[^\p{L}\p{N} ._()-]/gu, '_');
  n = n.replace(/\.{2,}/g, '.').replace(/ {2,}/g, ' ');
  n = n.replace(/^[.\s_]+/, '').replace(/[.\s]+$/, '');
  if (n === '' || /^_+$/.test(n)) return 'unnamed';

  const chars = Array.from(n);
  if (chars.length <= MAX_NAME) return n;
  const ext = /\.[^.]{1,20}$/u.exec(n)?.[0] ?? '';
  const extLength = Array.from(ext).length;
  const stem = chars.slice(0, MAX_NAME - extLength).join('').replace(/[.\s]+$/, '');
  return stem + ext;
}

export function fileKey(stem: string, depositId: string, number: string, fileName: string): string {
  return `${stem}/${depositId}/${number}/${cleanFileName(fileName)}`;
}

export function manifestKey(stem: string, depositId: string): string {
  return `${stem}/${depositId}/manifest.json`;
}
