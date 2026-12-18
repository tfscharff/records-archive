// Who is asking, and what they may do.
//
// Passcode mode: each department has a passcode, which allows depositing for that
// department only. The records manager part needs the records manager's own passcode and
// then a one-time code sent to one of the records manager addresses. When the install names
// the college's email domain, both kinds of sign-in need an address in it (`inDomain`, the
// same check college sign-in uses); a department sign-in still does not prove the address.
//
// College sign-in mode: name and email come from the college's own sign-in. The address
// must be in the college's domain and, if a deposit list is set, on it.
//
// Passcode mode with self-registration: see people.ts, which uses the helpers exported here
// for its own emailed code.
//
// Index items
//   passcode#<department> / passcode     salted scrypt hash ('passcode#manager' for the records manager)
//   signin#tries#<subject> / tries       wrong attempts, for slowing down guessing
//   signin#code#<email> / code           the one-time code in play (hashed)
//   signin#used#<email>#<hash> / used    written once when a code is used

import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { cleanDomain, inDomain } from '../shared/email';
import { findDepartment } from '../shared/schedules';
import { isManager } from './managers';
import { ApiError, type Deps, type IndexItem, type Session } from './ports';

export type { Session } from './ports';

const TOKEN_MS = 8 * 60 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;
const MAX_TRIES = 5;
export const CODE_MS = 10 * 60 * 1000;
export const MIN_PASSCODE = 8;
export const MIN_MANAGER_PASSCODE = 12;
const MANAGER = 'manager';

const WRONG_DEPARTMENT = 'That department or passcode is not right.';
const WRONG_MANAGER = 'That email address or passcode is not right.';
export const WRONG_CODE = 'That code is not right, or it has run out. Start again to get a new one.';
const LOCKED = 'Too many wrong tries. Wait 15 minutes, then try again.';

// ---- hashing ----------------------------------------------------------------

function hashPasscode(passcode: string, salt: string): string {
  return scryptSync(passcode.normalize('NFKC'), Buffer.from(salt, 'hex'), 64).toString('hex');
}

function newHash(passcode: string): { salt: string; hash: string } {
  const salt = randomBytes(16).toString('hex');
  return { salt, hash: hashPasscode(passcode, salt) };
}

function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

const DUMMY = newHash('a passcode nobody has');

/** Checks a passcode against a stored item. Takes as long when there is no item. */
function passcodeMatches(item: IndexItem | null, passcode: string): boolean {
  const salt = typeof item?.salt === 'string' ? item.salt : DUMMY.salt;
  const hash = typeof item?.hash === 'string' ? item.hash : DUMMY.hash;
  return sameHex(hashPasscode(passcode, salt), hash) && item !== null;
}

export function sign(deps: Deps, text: string): string {
  return createHmac('sha256', deps.config.signingSecret).update(text).digest('base64url');
}

// ---- slowing down guesses -----------------------------------------------------

const triesKey = (subject: string) => `signin#tries#${subject.toLowerCase()}`;
export const seconds = (ms: number) => Math.floor(ms / 1000);

export async function refuseIfLocked(deps: Deps, subject: string): Promise<void> {
  const item = await deps.index.get(triesKey(subject), 'tries');
  if (item && Number(item.lockedUntil) > deps.clock.now().getTime()) throw new ApiError(429, LOCKED);
}

export async function recordWrongTry(deps: Deps, subject: string): Promise<void> {
  const now = deps.clock.now().getTime();
  const item = await deps.index.get(triesKey(subject), 'tries');
  const recent = (Array.isArray(item?.fails) ? (item.fails as number[]) : []).filter((t) => t > now - WINDOW_MS);
  recent.push(now);
  const locked = recent.length >= MAX_TRIES;
  await deps.index.put({
    pk: triesKey(subject),
    sk: 'tries',
    kind: 'signin',
    fails: locked ? [] : recent,
    lockedUntil: locked ? now + LOCK_MS : 0,
    expires: seconds(now + WINDOW_MS + LOCK_MS),
  });
}

export async function clearTries(deps: Deps, subject: string): Promise<void> {
  const item = await deps.index.get(triesKey(subject), 'tries');
  if (item) await deps.index.put({ ...item, fails: [], lockedUntil: 0 });
}

// ---- tokens -------------------------------------------------------------------

export function tokenFor(deps: Deps, session: Session): string {
  const payload = Buffer.from(
    JSON.stringify({ ...session, exp: deps.clock.now().getTime() + TOKEN_MS }),
  ).toString('base64url');
  return `${payload}.${sign(deps, payload)}`;
}

/** Passcode mode: the session a token stands for, or null if it is not ours or has run out. */
export function sessionFromToken(deps: Deps, token: string): Session | null {
  if (deps.config.signInMode !== 'passcode' || typeof token !== 'string') return null;
  const pieces = token.split('.');
  if (pieces.length !== 2 || !pieces[0] || !pieces[1]) return null;
  const expected = Buffer.from(sign(deps, pieces[0]));
  const given = Buffer.from(pieces[1]);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const p = JSON.parse(Buffer.from(pieces[0], 'base64url').toString('utf8')) as Record<string, unknown>;
    if (typeof p.exp !== 'number' || p.exp <= deps.clock.now().getTime()) return null;
    if ((p.role !== 'staff' && p.role !== 'manager') || typeof p.name !== 'string' || typeof p.email !== 'string') {
      return null;
    }
    const session: Session = { role: p.role, name: p.name, email: p.email, verified: p.verified === true };
    if (p.role === 'staff' && p.person === true) {
      // A sign-in by emailed code under a role (people.ts). The departments here are what the
      // role was at sign-in; the service reads the stored role again on every request.
      session.person = true;
      if (typeof p.department === 'string') session.department = p.department;
      if (Array.isArray(p.departments) && p.departments.every((d) => typeof d === 'string')) session.departments = p.departments as string[];
    } else if (p.role === 'staff') {
      if (typeof p.department !== 'string') return null;
      session.department = p.department;
    }
    return session;
  } catch {
    return null;
  }
}

/**
 * College sign-in mode: the session for an account's claims, or null if it is not let in.
 * `manager` says whether the address is on the stored list of records managers; the service
 * looks that up (managers.ts) before calling this.
 */
export function sessionFromClaims(deps: Deps, claims: Record<string, unknown>, manager: boolean): Session | null {
  const { config } = deps;
  if (config.signInMode !== 'college' || typeof claims.email !== 'string') return null;
  if (claims.email_verified === false || claims.email_verified === 'false') return null;
  const email = claims.email.trim().toLowerCase();
  if (!inDomain(email, config.allowedEmailDomain)) return null;

  const onList = (list: string[]) => list.some((address) => address.trim().toLowerCase() === email);
  if (!manager && config.depositorEmails.length > 0 && !onList(config.depositorEmails)) return null;
  const name = typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : email;
  return { role: manager ? 'manager' : 'staff', name, email, verified: true };
}

// ---- department passcodes -------------------------------------------------------

export function requirePasscodeMode(deps: Deps): void {
  if (deps.config.signInMode !== 'passcode') throw new ApiError(404, 'Passcodes are not used here.');
}

/**
 * Passcode mode, when the install names the college's email domain: refuses an address
 * outside it, naming the domain so an honest person can correct it. Checked before the
 * passcode and not counted as a wrong try, so it says nothing about the passcode. With no
 * domain set, any address is taken, as before.
 */
export function requireCollegeAddress(deps: Deps, email: string): void {
  const domain = cleanDomain(deps.config.allowedEmailDomain);
  if (domain && !inDomain(email, domain)) throw new ApiError(400, `Use your ${domain} email address.`);
}

export async function passcodeSignIn(
  deps: Deps,
  department: string,
  passcode: string,
  name: string,
  email: string,
): Promise<string> {
  requirePasscodeMode(deps);
  requireCollegeAddress(deps, email);
  const subject = `department:${department}`;
  await refuseIfLocked(deps, subject);
  const item = department.trim().toLowerCase() === MANAGER ? null : await deps.index.get(`passcode#${department}`, 'passcode');
  if (!passcodeMatches(item, passcode)) {
    await recordWrongTry(deps, subject);
    throw new ApiError(401, WRONG_DEPARTMENT);
  }
  await clearTries(deps, subject);
  return tokenFor(deps, {
    role: 'staff',
    name: name.trim(),
    email: email.trim().toLowerCase(),
    verified: false,
    department,
  });
}

export async function setPasscode(
  deps: Deps,
  who: Session,
  department: string | 'manager',
  passcode: string,
): Promise<void> {
  requirePasscodeMode(deps);
  if (who.role !== 'manager') throw new ApiError(403, 'Only the records manager can do this.');
  const forManager = department === MANAGER;
  const least = forManager ? MIN_MANAGER_PASSCODE : MIN_PASSCODE;
  if (passcode.length < least) throw new ApiError(400, `The passcode must be at least ${least} characters long.`);
  if (!forManager && !findDepartment(await deps.schedules(), department)) {
    throw new ApiError(400, `There is no department called "${department}" in the schedules.`);
  }
  await deps.index.put({
    pk: `passcode#${department}`,
    sk: 'passcode',
    kind: 'passcode',
    department,
    ...newHash(passcode),
    setBy: who.email,
    setAt: deps.clock.now().toISOString(),
  });
}

// ---- records manager ------------------------------------------------------------

/** Whether an address is on the stored list of records managers (managers.ts). */
const isManagerEmail = (deps: Deps, email: string) => isManager(deps, email);

export function newCode(deps: Deps): string {
  const seed = `${deps.clock.random()}${deps.clock.random()}${deps.clock.random()}${deps.clock.now().getTime()}`;
  const number = createHmac('sha256', deps.config.signingSecret).update(`code:${seed}`).digest().readUInt32BE(0);
  return String(number % 1_000_000).padStart(6, '0');
}

/**
 * Checks the records manager's passcode and mails a one-time code. If no records manager
 * passcode has been set yet, the passcode given here becomes it once the code is confirmed:
 * holding one of the records manager mailboxes is the proof.
 */
export async function managerSignInStart(deps: Deps, passcode: string, email: string): Promise<void> {
  requirePasscodeMode(deps);
  // Applies to the records manager addresses too: a listed address outside the domain is refused.
  requireCollegeAddress(deps, email);
  const address = email.trim().toLowerCase();
  const subject = `manager:${address}`;
  await refuseIfLocked(deps, subject);

  const known = await isManagerEmail(deps, address);
  const item = await deps.index.get(`passcode#${MANAGER}`, 'passcode');
  let pending: { salt: string; hash: string } | null = null;
  if (item || !known) {
    if (!passcodeMatches(item, passcode) || !known) {
      await recordWrongTry(deps, subject);
      throw new ApiError(401, WRONG_MANAGER);
    }
  } else {
    if (passcode.length < MIN_MANAGER_PASSCODE) {
      throw new ApiError(
        400,
        `No records manager passcode has been set yet. Choose one of at least ${MIN_MANAGER_PASSCODE} characters.`,
      );
    }
    pending = newHash(passcode);
  }

  const code = newCode(deps);
  const now = deps.clock.now().getTime();
  const codeItem: IndexItem = {
    pk: `signin#code#${address}`,
    sk: 'code',
    kind: 'signin',
    codeHash: sign(deps, `code:${address}:${code}`),
    until: now + CODE_MS,
    pending,
    expires: seconds(now + CODE_MS),
  };
  await deps.index.put(codeItem);
  try {
    await deps.mailer.send(
      [address],
      `Your sign-in code for the ${deps.config.college} records archive`,
      [
        `Your code is ${code}`,
        '',
        'It works once, for the next 10 minutes.',
        'If you did not just try to sign in, someone else knows the records manager passcode: change it.',
      ].join('\n'),
    );
  } catch (error) {
    // Only a records manager address with the right passcode gets this far, so saying the mail
    // failed tells a stranger nothing. The code was never sent: it is spent at once, and any
    // passcode chosen with it is dropped, so nothing is saved.
    console.error('Could not send the records manager sign-in code', error);
    await deps.index.put({ ...codeItem, until: 0, pending: null });
    throw new ApiError(
      503,
      `The sign-in code could not be emailed to ${address}. Nothing has been changed. Tell whoever installed the archive: the archive may not yet be allowed to send email to that address.`,
    );
  }
}

export async function managerSignInFinish(deps: Deps, email: string, code: string, name?: string): Promise<string> {
  requirePasscodeMode(deps);
  requireCollegeAddress(deps, email);
  const address = email.trim().toLowerCase();
  const subject = `manager:${address}`;
  await refuseIfLocked(deps, subject);

  const item = await deps.index.get(`signin#code#${address}`, 'code');
  const hash = sign(deps, `code:${address}:${code.trim()}`);
  const good =
    item !== null &&
    (await isManagerEmail(deps, address)) &&
    typeof item.codeHash === 'string' &&
    item.codeHash.length === hash.length &&
    timingSafeEqual(Buffer.from(item.codeHash), Buffer.from(hash)) &&
    Number(item.until) > deps.clock.now().getTime();
  if (!good) {
    await recordWrongTry(deps, subject);
    throw new ApiError(401, WRONG_CODE);
  }
  // Written once: of two requests carrying the same code, only the first gets a session.
  const first = await deps.index.putIfAbsent({
    pk: `signin#used#${address}#${hash}`,
    sk: 'used',
    kind: 'signin',
    expires: seconds(deps.clock.now().getTime() + 24 * 60 * 60 * 1000),
  });
  if (!first) throw new ApiError(401, WRONG_CODE);

  const pending = item.pending as { salt: string; hash: string } | null;
  if (pending && !(await deps.index.get(`passcode#${MANAGER}`, 'passcode'))) {
    await deps.index.put({
      pk: `passcode#${MANAGER}`,
      sk: 'passcode',
      kind: 'passcode',
      department: MANAGER,
      ...pending,
      setBy: address,
      setAt: deps.clock.now().toISOString(),
    });
  }
  await clearTries(deps, subject);
  // The name is the records manager's own word, as a department sign-in's is; the address is proven.
  return tokenFor(deps, { role: 'manager', name: name?.trim() || 'Records manager', email: address, verified: true });
}
