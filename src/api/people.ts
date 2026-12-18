// People who register themselves, and the roles records managers give them.
//
// Passcode mode with `selfRegistration` on, and only then. Someone enters their name and an
// address in the college's email domain. The service asks the email service to send that
// address its confirmation link (the only email an address that has not confirmed can be
// sent while the email service is in its sandbox) and keeps them as registered and waiting.
// Once the email service reports the address as confirmed, a records manager may give the
// person a role: depositor for one or more departments, or for any. A depositor signs in
// with a one-time code emailed to that address, with no passcode.
//
// The records manager role is not kept here. It is the stored list in managers.ts, as
// before, so nothing about existing managers is moved or rewritten: the list of people
// shows each manager beside the people who registered, and "make a records manager" adds
// to that same list.
//
// Registration is open to the internet, so:
//   - it never says whether an address is registered, confirmed or has a role: every
//     address in the domain gets the same answer;
//   - one address is sent at most one link every 10 minutes and 3 a day;
//   - all addresses together are sent at most `maxRegistrationsPerDay` links a day, and
//     once that is spent everyone is told so in the same words, whatever they typed;
//   - sign-in codes have limits of the same two kinds.
//
// Index items
//   people / person#<address>          someone who registered; never deleted
//   counter#register#<day> / links     confirmation links asked for that day (UTC)
//   counter#codes#<day> / sent         sign-in codes mailed to people that day (UTC)
//   signin#pcode#<address> / code      a person's one-time code in play (hashed), and when codes were sent
//   signin#used#<address>#<hash> / used  written once when a code is used

import { timingSafeEqual } from 'node:crypto';
import { recordChange, requireManager } from './admin';
import {
  CODE_MS,
  WRONG_CODE,
  clearTries,
  newCode,
  recordWrongTry,
  refuseIfLocked,
  requireCollegeAddress,
  requirePasscodeMode,
  seconds,
  sign,
  tokenFor,
} from './auth';
import { activeManagers, addAddress, isManager, sendLinkAgain } from './managers';
import { ApiError, type Deps, type IndexItem, type Session } from './ports';
import { cleanDomain } from '../shared/email';
import { findDepartment } from '../shared/schedules';

/** The departments a depositor may send records for: any, or the ones named. */
export type Depositor = 'any' | string[];

export interface PersonItem extends IndexItem {
  kind: 'person';
  email: string;
  /** Their own word, as typed when registering. */
  name: string;
  registeredAt: string;
  /** When a confirmation link was last asked for, or null if none ever went. */
  linkSentAt: string | null;
  /** When links were asked for in the last day (milliseconds), for the limit on one address. */
  links: number[];
  /** When the email service was first seen to report the address as confirmed. */
  verifiedAt: string | null;
  /** When the email service was last asked and said "not yet". */
  checkedAt: string | null;
  depositor: Depositor | null;
  roleBy: string | null;
  roleAt: string | null;
}

export interface PersonView {
  email: string;
  name: string;
  /** Null for a records manager who never registered: they were added by address. */
  registeredAt: string | null;
  state: 'waiting' | 'link-ran-out' | 'confirmed' | 'not-registered';
  linkSentAt: string | null;
  manager: boolean;
  you: boolean;
  depositor: Depositor | null;
  roleBy: string | null;
  roleAt: string | null;
}

export interface PeopleView {
  people: PersonView[];
  /** People still waiting whom this look did not ask the email service about. Look again for them. */
  notChecked: number;
}

const PK = 'people';
const skOf = (email: string) => `person#${email}`;
const clean = (email: string) => email.trim().toLowerCase();

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The confirmation link works for 24 hours. */
export const LINK_MS = DAY;
export const LINK_GAP_MS = 10 * MINUTE;
export const LINKS_PER_DAY = 3;
export const CODE_GAP_MS = MINUTE;
export const CODES_PER_HOUR = 5;
/** Sign-in codes mailed to people in one day, all together. Leaves room in the sandbox's 200 a day. */
export const PERSON_CODES_PER_DAY = 100;
/**
 * How many waiting people one look at the list asks the email service about. The email
 * service takes about one such question a second, and each person can need two.
 */
export const CHECKS_PER_LIST = 5;

const TOO_MANY_REGISTRATIONS =
  'Too many people have registered today, so no more confirmation emails can go out until tomorrow. Try again tomorrow, or tell the records manager.';
const TOO_MANY_CODES = 'Too many sign-in codes have been sent today. Try again tomorrow, or tell the records manager.';

/** Whether people may register here: passcode mode, switched on, with a college email domain to hold them to. */
export function registrationOpen(deps: Deps): boolean {
  const { config } = deps;
  return config.signInMode === 'passcode' && config.selfRegistration && cleanDomain(config.allowedEmailDomain) !== '';
}

function requireRegistration(deps: Deps): void {
  requirePasscodeMode(deps);
  if (!registrationOpen(deps)) throw new ApiError(404, 'Registering is not used here.');
}

async function person(deps: Deps, email: string): Promise<PersonItem | null> {
  return (await deps.index.get(PK, skOf(email))) as PersonItem | null;
}

// ---- the two daily budgets ---------------------------------------------------------------

const day = (deps: Deps) => deps.clock.now().toISOString().slice(0, 10);
const linkCount = (deps: Deps): [string, string] => [`counter#register#${day(deps)}`, 'links'];
const codeCount = (deps: Deps): [string, string] => [`counter#codes#${day(deps)}`, 'sent'];

/** True when the day's budget is already used up. Read only, so asking costs nothing. */
async function spent(deps: Deps, [pk, sk]: [string, string], most: number): Promise<boolean> {
  return Number((await deps.index.get(pk, sk))?.last ?? 0) >= most;
}

/** Takes one from the day's budget in one atomic step. False when there was none left. */
async function take(deps: Deps, [pk, sk]: [string, string], most: number): Promise<boolean> {
  return (await deps.index.reserve(pk, sk, 1)) <= most;
}

// ---- registering -------------------------------------------------------------------------

/**
 * Registers someone, or sends a waiting person their link again. Whatever the address is to
 * the archive already (unknown, waiting, confirmed, with a role, a records manager), the
 * answer is the same, so nobody can use this to find out.
 */
export async function register(deps: Deps, name: string, email: string): Promise<void> {
  requireRegistration(deps);
  const address = clean(email);
  // Outside the college's domain: refused in plain words, naming the domain. This says
  // nothing about who is registered.
  requireCollegeAddress(deps, address);
  // Said to everyone alike once the day's links are spent, before the address is looked at.
  if (await spent(deps, linkCount(deps), deps.config.maxRegistrationsPerDay)) throw new ApiError(429, TOO_MANY_REGISTRATIONS);

  const now = deps.clock.now();
  const existing = await person(deps, address);
  if (existing?.verifiedAt) {
    // Nothing to send. The name they give now is kept until a role has been decided on it.
    if (existing.depositor === null && existing.name !== name.trim()) await deps.index.put({ ...existing, name: name.trim() });
    return;
  }
  const recent = (existing?.links ?? []).filter((t) => t > now.getTime() - DAY);
  const allowed = recent.length < LINKS_PER_DAY && recent.every((t) => t <= now.getTime() - LINK_GAP_MS);
  const item: PersonItem = {
    pk: PK,
    sk: skOf(address),
    kind: 'person',
    email: address,
    registeredAt: now.toISOString(),
    linkSentAt: null,
    verifiedAt: null,
    checkedAt: null,
    depositor: null,
    roleBy: null,
    roleAt: null,
    ...existing,
    name: name.trim(),
    links: recent,
  };
  if (!allowed) {
    // Asked again too soon, or too often today: the name is kept, no link goes out.
    await deps.index.put(item);
    return;
  }
  if (!(await take(deps, linkCount(deps), deps.config.maxRegistrationsPerDay))) throw new ApiError(429, TOO_MANY_REGISTRATIONS);
  await deps.index.put({ ...item, links: [...recent, now.getTime()], linkSentAt: now.toISOString() });
  try {
    // An address that can already be sent email (it confirmed before, or the college's whole
    // domain is confirmed) needs no link.
    if ((await deps.mailCheck.state(address)) === 'can-receive') {
      await deps.index.put({ ...item, verifiedAt: now.toISOString() });
      return;
    }
    await deps.mailCheck.askToConfirm(address, existing !== null);
  } catch (error) {
    // The same answer goes back, but this try is not counted against the address, so the
    // person can ask again at once.
    console.error('Could not ask for a confirmation link for someone registering', error);
    await deps.index.put(item);
  }
}

// ---- what a person may do -------------------------------------------------------------------

export interface Access {
  name: string;
  departments: Depositor;
}

/**
 * What an address may do when it signs in with an emailed code: nothing (null), or deposit
 * for these departments. A records manager may deposit for any; anyone else needs a
 * confirmed address and a depositor role. Read on every request such a session makes, so a
 * role that is changed or taken away counts at once.
 */
export async function personAccess(deps: Deps, email: string): Promise<Access | null> {
  const address = clean(email);
  const [found, manager] = await Promise.all([person(deps, address), isManager(deps, address)]);
  const name = found?.name || address;
  if (manager) return { name, departments: 'any' };
  if (found && found.verifiedAt && found.depositor) return { name, departments: found.depositor };
  return null;
}

function sessionFor(email: string, access: Access): Session {
  const session: Session = { role: 'staff', name: access.name, email, verified: true, person: true };
  if (access.departments !== 'any') {
    if (access.departments.length === 1) session.department = access.departments[0]!;
    else session.departments = [...access.departments];
  }
  return session;
}

/** The session of a person's token as it stands now, or null if their role is gone. */
export async function currentPersonSession(deps: Deps, session: Session): Promise<Session | null> {
  // An install that turns registration off again ends these sign-ins with it.
  if (!registrationOpen(deps)) return null;
  const access = await personAccess(deps, session.email);
  return access ? sessionFor(clean(session.email), access) : null;
}

// ---- signing in with an emailed code ------------------------------------------------------

const codeKey = (address: string) => `signin#pcode#${address}`;
const codeHash = (deps: Deps, address: string, code: string) => sign(deps, `pcode:${address}:${code}`);

/**
 * Mails a one-time code to an address that has a role. An address with no role gets nothing,
 * and the answer is the same either way. The code is kept apart from the records manager's
 * (another key, another hash), so it can never stand in for one.
 */
export async function personSignInStart(deps: Deps, email: string): Promise<void> {
  requireRegistration(deps);
  requireCollegeAddress(deps, email);
  const address = clean(email);
  await refuseIfLocked(deps, `person:${address}`);
  if (await spent(deps, codeCount(deps), PERSON_CODES_PER_DAY)) throw new ApiError(429, TOO_MANY_CODES);
  if (!(await personAccess(deps, address))) return;

  const now = deps.clock.now().getTime();
  const before = await deps.index.get(codeKey(address), 'code');
  const sent = (Array.isArray(before?.sent) ? (before.sent as number[]) : []).filter((t) => t > now - HOUR);
  // Asked again within a minute, or too often this hour: the code already sent still stands.
  if (sent.length >= CODES_PER_HOUR || sent.some((t) => t > now - CODE_GAP_MS)) return;
  if (!(await take(deps, codeCount(deps), PERSON_CODES_PER_DAY))) throw new ApiError(429, TOO_MANY_CODES);

  const code = newCode(deps);
  const item: IndexItem = {
    pk: codeKey(address),
    sk: 'code',
    kind: 'signin',
    codeHash: codeHash(deps, address, code),
    until: now + CODE_MS,
    sent: [...sent, now],
    expires: seconds(now + HOUR),
  };
  await deps.index.put(item);
  try {
    await deps.mailer.send(
      [address],
      `Your sign-in code for the ${deps.config.college} records archive`,
      [`Your code is ${code}`, '', 'It works once, for the next 10 minutes.', 'If you did not just try to sign in, you can ignore this email.'].join('\n'),
    );
  } catch (error) {
    // Not said to the person asking: that would tell a stranger the address has a role.
    console.error('Could not send a sign-in code to a person with a role', error);
    await deps.index.put({ ...item, until: 0 });
  }
}

export async function personSignInFinish(deps: Deps, email: string, code: string): Promise<string> {
  requireRegistration(deps);
  requireCollegeAddress(deps, email);
  const address = clean(email);
  const subject = `person:${address}`;
  await refuseIfLocked(deps, subject);

  const item = await deps.index.get(codeKey(address), 'code');
  const hash = codeHash(deps, address, code.trim());
  const access = await personAccess(deps, address);
  const good =
    item !== null &&
    access !== null &&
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
    expires: seconds(deps.clock.now().getTime() + DAY),
  });
  if (!first) throw new ApiError(401, WRONG_CODE);
  await clearTries(deps, subject);
  return tokenFor(deps, sessionFor(address, access));
}

// ---- the records manager's list of people ---------------------------------------------------

const linkTime = (p: PersonItem) => Date.parse(p.linkSentAt ?? p.registeredAt);
/** True when the email service said "not yet" after the last link had run out: nothing can change until a new link goes. */
const settled = (p: PersonItem) => p.checkedAt !== null && Date.parse(p.checkedAt) > linkTime(p) + LINK_MS;

/** Asks the email service about one waiting person and keeps the answer. Throws if it cannot be asked. */
async function refresh(deps: Deps, email: string): Promise<void> {
  const state = await deps.mailCheck.state(email);
  // Read again just before writing, so a role given meanwhile is not written over.
  const now = await person(deps, email);
  if (!now || now.verifiedAt) return;
  const at = deps.clock.now().toISOString();
  await deps.index.put(state === 'can-receive' ? { ...now, verifiedAt: at } : { ...now, checkedAt: at });
}

/**
 * Everyone who registered, and every records manager, with where each stands. Looking asks
 * the email service about a few of the people still waiting (those it has gone longest
 * without asking about), so a person who has confirmed moves on by themselves.
 */
export async function listPeople(deps: Deps, who: Session): Promise<PeopleView> {
  requireManager(who);
  let items = (await deps.index.query(PK, 'person#')) as PersonItem[];
  const due = items
    .filter((p) => !p.verifiedAt && !settled(p))
    .sort((a, b) => (a.checkedAt ?? '').localeCompare(b.checkedAt ?? ''));
  let checked = 0;
  for (const p of due.slice(0, CHECKS_PER_LIST)) {
    try {
      await refresh(deps, p.email);
      checked++;
    } catch (error) {
      console.error('Could not check whether someone who registered has confirmed their address', error);
      break;
    }
  }
  if (checked > 0) items = (await deps.index.query(PK, 'person#')) as PersonItem[];

  const managers = await activeManagers(deps);
  const isManagerNow = new Set(managers.map((m) => m.email));
  const me = clean(who.email);
  const nowMs = deps.clock.now().getTime();
  const people: PersonView[] = items.map((p) => ({
    email: p.email,
    name: p.name,
    registeredAt: p.registeredAt,
    state: p.verifiedAt ? 'confirmed' : nowMs > linkTime(p) + LINK_MS ? 'link-ran-out' : 'waiting',
    linkSentAt: p.linkSentAt,
    manager: isManagerNow.has(p.email),
    you: p.email === me,
    depositor: p.depositor,
    roleBy: p.roleBy,
    roleAt: p.roleAt,
  }));
  const registered = new Set(items.map((p) => p.email));
  for (const m of managers) {
    if (registered.has(m.email)) continue;
    people.push({
      email: m.email,
      name: '',
      registeredAt: null,
      state: 'not-registered',
      linkSentAt: null,
      manager: true,
      you: m.email === me,
      depositor: null,
      roleBy: m.addedBy,
      roleAt: m.addedAt,
    });
  }
  people.sort((a, b) => a.email.localeCompare(b.email));
  return { people, notChecked: due.length - checked };
}

async function confirmedPerson(deps: Deps, address: string): Promise<PersonItem> {
  const found = await person(deps, address);
  if (!found) throw new ApiError(404, `${address} has not registered.`);
  if (!found.verifiedAt) throw new ApiError(409, `${address} has not confirmed their email address yet, so they cannot be given a role.`);
  return found;
}

/**
 * Gives a confirmed person the depositor role for these departments (or any), changes it, or
 * takes it away (null). Written to the log. The first time someone is given the role they
 * are told by email, since their address can now be sent to.
 */
export async function setDepositor(deps: Deps, who: Session, email: string, depositor: Depositor | null): Promise<void> {
  requireManager(who);
  const address = clean(email);
  let now: Depositor | null = depositor;
  // Taking a role away needs nothing of the person; giving one needs a confirmed address.
  const found = depositor === null ? await person(deps, address) : await confirmedPerson(deps, address);
  if (!found) throw new ApiError(404, `${address} has not registered.`);
  if (depositor !== null && depositor !== 'any') {
    const schedules = await deps.schedules();
    const names = new Set<string>();
    for (const wanted of depositor) {
      const department = findDepartment(schedules, wanted);
      if (!department) throw new ApiError(400, `There is no department called "${wanted}" in the schedules.`);
      names.add(department.name);
    }
    if (names.size === 0) throw new ApiError(400, 'Choose at least one department.');
    now = [...names].sort();
  }
  const was = found.depositor;
  await deps.index.put({ ...found, depositor: now, roleBy: who.email, roleAt: deps.clock.now().toISOString() });
  await recordChange(deps, who, 'person.depositor', { email: address, was, now });
  if (was === null && now !== null) {
    try {
      await deps.mailer.send(
        [address],
        `You can now send records to the ${deps.config.college} records archive`,
        [
          `A records manager has given you access to send records to the ${deps.config.college} records archive${now === 'any' ? '' : ` for ${now.join(', ')}`}.`,
          '',
          deps.config.siteUrl ? `Sign in at ${deps.config.siteUrl} with this email address. We email you a code each time.` : 'Sign in with this email address. We email you a code each time.',
        ].join('\n'),
      );
    } catch (error) {
      console.error('Could not tell someone they were given a role', error);
    }
  }
}

/**
 * Makes a confirmed person a records manager: they join the stored list of records managers
 * (managers.ts), with its own rules and log entry. Taking that away again is done there.
 */
export async function makeManager(deps: Deps, who: Session, email: string): Promise<void> {
  requireManager(who);
  const address = clean(email);
  await confirmedPerson(deps, address);
  await addAddress(deps, who, 'manager', address);
}

/** Sends the confirmation link again: to a person still waiting, or to an address on the managers' lists. */
export async function resendLink(deps: Deps, who: Session, email: string): Promise<void> {
  requireManager(who);
  const address = clean(email);
  const found = await person(deps, address);
  if (!found || found.verifiedAt) return sendLinkAgain(deps, who, address);
  try {
    await deps.mailCheck.askToConfirm(address, true);
  } catch (error) {
    console.error('Could not send the confirmation link again', error);
    throw new ApiError(502, 'The link could not be sent. Try again in a minute.');
  }
  const now = deps.clock.now();
  const latest = (await person(deps, address)) ?? found;
  await deps.index.put({ ...latest, linkSentAt: now.toISOString(), checkedAt: null });
}
