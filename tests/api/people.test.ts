import { describe, expect, it } from 'vitest';
import { managerSignInFinish, managerSignInStart, passcodeSignIn, sessionFromToken, setPasscode } from '../../src/api/auth';
import { handler } from '../../src/api/http';
import { addAddress, isManager, listManagers, removeAddress } from '../../src/api/managers';
import type { MemoryDeps } from '../../src/api/memory';
import {
  CHECKS_PER_LIST,
  CODES_PER_HOUR,
  LINKS_PER_DAY,
  PERSON_CODES_PER_DAY,
  listPeople,
  makeManager,
  personAccess,
  personSignInFinish,
  personSignInStart,
  register,
  resendLink,
  setDepositor,
  type PersonItem,
} from '../../src/api/people';
import { ApiError, type Config } from '../../src/api/ports';
import { depositInput, manager, newDeps, staff } from './helpers';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PASSCODE = 'a long records passcode';

/** An install with self-registration on, as the template's `SelfRegistration: on` gives. */
const open = (overrides: Partial<Config> = {}) => newDeps({ selfRegistration: true, ...overrides });

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error('Expected the call to be refused.');
}

const stored = async (deps: MemoryDeps, email: string) => (await deps.index.get('people', `person#${email}`)) as PersonItem | null;
const everyone = async (deps: MemoryDeps) => (await deps.index.query('people', 'person#')) as PersonItem[];
const audits = async (deps: MemoryDeps) => (await deps.index.query('audit', 'audit#')).map((a) => ({ action: a.action, by: a.by, detail: a.detail }));
const mailedCode = (deps: MemoryDeps) => /\b(\d{6})\b/.exec(deps.mailer.sent.at(-1)!.text)![1]!;

function post(deps: MemoryDeps, path: string, body: unknown, token?: string) {
  return handler({ method: 'POST', path, headers: token ? { authorization: `Bearer ${token}` } : {}, query: {}, body: JSON.stringify(body) }, deps);
}

function call(deps: MemoryDeps, method: string, path: string, token: string, body?: unknown) {
  return handler({ method, path, headers: { authorization: `Bearer ${token}` }, query: {}, body: body === undefined ? null : JSON.stringify(body) }, deps);
}

/** Registers someone and has the email service report their address as confirmed. */
async function confirmed(deps: MemoryDeps, email: string, name = 'Pat Example'): Promise<void> {
  await register(deps, name, email);
  deps.mailCheck.confirmed.add(email);
  await listPeople(deps, manager);
  expect((await stored(deps, email))!.verifiedAt).not.toBeNull();
}

/** A confirmed person with the depositor role, signed in with an emailed code. Returns their token. */
async function signedIn(deps: MemoryDeps, email: string, depositor: 'any' | string[]): Promise<string> {
  await confirmed(deps, email);
  await setDepositor(deps, manager, email, depositor);
  await personSignInStart(deps, email);
  return personSignInFinish(deps, email, mailedCode(deps));
}

describe('whether people can register', () => {
  it('is off unless the install turns it on, in passcode mode, with a college email domain', async () => {
    for (const deps of [newDeps(), newDeps({ selfRegistration: true, allowedEmailDomain: '' }), newDeps({ selfRegistration: true, signInMode: 'college' })]) {
      expect((await refusal(register(deps, 'Pat Example', 'pat@example.edu'))).status).toBe(404);
      expect((await refusal(personSignInStart(deps, 'pat@example.edu'))).status).toBe(404);
      expect((await refusal(personSignInFinish(deps, 'pat@example.edu', '123456'))).status).toBe(404);
      expect(await everyone(deps)).toEqual([]);
      expect(deps.mailCheck.asked).toEqual([]);
    }
  });

  it('tells the page, so the page offers it only where it is on', async () => {
    const config = async (deps: MemoryDeps) => JSON.parse((await handler({ method: 'GET', path: '/api/config', headers: {}, query: {}, body: null }, deps)).body);
    expect((await config(open())).selfRegistration).toBe(true);
    expect((await config(newDeps())).selfRegistration).toBe(false);
    expect((await config(newDeps({ selfRegistration: true, allowedEmailDomain: '' }))).selfRegistration).toBe(false);
  });
});

describe('registering', () => {
  it('records the person as waiting and asks for the confirmation link to be sent', async () => {
    const deps = open();
    await register(deps, ' Pat Example ', ' Pat@Example.EDU ');
    expect(await stored(deps, 'pat@example.edu')).toMatchObject({
      kind: 'person',
      email: 'pat@example.edu',
      name: 'Pat Example',
      registeredAt: '2026-12-11T15:30:00.000Z',
      linkSentAt: '2026-12-11T15:30:00.000Z',
      verifiedAt: null,
      depositor: null,
    });
    expect(deps.mailCheck.asked).toEqual([{ address: 'pat@example.edu', again: false }]);
    // The archive itself sends them nothing: only the confirmation link can reach them yet.
    expect(deps.mailer.sent).toEqual([]);
    expect(await personAccess(deps, 'pat@example.edu')).toBeNull();
  });

  it('refuses any address outside the college domain, in plain words, and keeps nothing', async () => {
    const deps = open();
    for (const address of ['pat@elsewhere.example', 'pat@mail.example.edu', 'pat@example.edu.evil.example']) {
      const refused = await refusal(register(deps, 'Pat Example', address));
      expect(refused.status).toBe(400);
      expect(refused.message).toBe('Use your example.edu email address.');
    }
    expect((await post(deps, '/api/register', { name: 'Pat Example', email: 'a@evil.example@example.edu' })).status).toBe(400);
    expect((await post(deps, '/api/register', { name: '', email: 'pat@example.edu' })).status).toBe(400);
    expect(await everyone(deps)).toEqual([]);
    expect(deps.mailCheck.asked).toEqual([]);
  });

  it('is harmless twice: one record, and no second link within 10 minutes', async () => {
    const deps = open();
    await register(deps, 'Pat Example', 'pat@example.edu');
    deps.clock.advance(9 * MINUTE);
    await register(deps, 'Pat E. Example', 'PAT@example.edu');
    expect(await everyone(deps)).toHaveLength(1);
    expect(deps.mailCheck.asked).toHaveLength(1);
    // The name they gave last is the one kept, and the first registration date stands.
    expect(await stored(deps, 'pat@example.edu')).toMatchObject({ name: 'Pat E. Example', registeredAt: '2026-12-11T15:30:00.000Z' });
  });

  it('sends the link again after 10 minutes, at most 3 times a day to one address', async () => {
    const deps = open();
    for (let i = 0; i < 6; i++) {
      await register(deps, 'Pat Example', 'pat@example.edu');
      deps.clock.advance(11 * MINUTE);
    }
    expect(LINKS_PER_DAY).toBe(3);
    expect(deps.mailCheck.asked).toEqual([
      { address: 'pat@example.edu', again: false },
      { address: 'pat@example.edu', again: true },
      { address: 'pat@example.edu', again: true },
    ]);
    deps.clock.advance(DAY);
    await register(deps, 'Pat Example', 'pat@example.edu');
    expect(deps.mailCheck.asked).toHaveLength(4);
    expect(await everyone(deps)).toHaveLength(1);
  });

  it('stops sending links for the day once the limit for all addresses is spent, and says so to everyone alike', async () => {
    const deps = open({ maxRegistrationsPerDay: 2 });
    await register(deps, 'One', 'one@example.edu');
    await register(deps, 'Two', 'two@example.edu');
    const stranger = await post(deps, '/api/register', { name: 'Three', email: 'three@example.edu' });
    const known = await post(deps, '/api/register', { name: 'One', email: 'one@example.edu' });
    expect(stranger.status).toBe(429);
    expect(JSON.parse(stranger.body).error).toContain('Too many people have registered today');
    // Someone already registered is told the same, so the refusal says nothing about an address.
    expect(known).toEqual(stranger);
    expect(deps.mailCheck.asked).toHaveLength(2);
    expect(await stored(deps, 'three@example.edu')).toBeNull();
    // An address outside the domain is still told why, whatever the day's count.
    expect((await post(deps, '/api/register', { name: 'Four', email: 'four@elsewhere.example' })).status).toBe(400);

    deps.clock.advance(DAY);
    expect((await post(deps, '/api/register', { name: 'Three', email: 'three@example.edu' })).status).toBe(200);
    expect(deps.mailCheck.asked).toHaveLength(3);
  });

  it('does not count a repeat that sends nothing against the limit for all addresses', async () => {
    const deps = open({ maxRegistrationsPerDay: 2 });
    for (let i = 0; i < 10; i++) await register(deps, 'One', 'one@example.edu');
    await register(deps, 'Two', 'two@example.edu');
    expect(deps.mailCheck.asked.map((a) => a.address)).toEqual(['one@example.edu', 'two@example.edu']);
  });

  it('gives the same answer whatever the address is to the archive already', async () => {
    const deps = open();
    await register(deps, 'Waiting Person', 'waiting@example.edu');
    await confirmed(deps, 'confirmed@example.edu');
    await confirmed(deps, 'depositor@example.edu');
    await setDepositor(deps, manager, 'depositor@example.edu', 'any');
    deps.clock.advance(HOUR);
    const answers = [];
    for (const email of ['stranger@example.edu', 'waiting@example.edu', 'confirmed@example.edu', 'depositor@example.edu', 'records@example.edu']) {
      answers.push(await post(deps, '/api/register', { name: 'Someone', email }));
    }
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(answers[0]!.status).toBe(200);
    expect(JSON.parse(answers[0]!.body)).toEqual({ registered: true });
  });

  it('keeps the name a role was decided on: registering again cannot change it', async () => {
    const deps = open();
    await confirmed(deps, 'pat@example.edu', 'Pat Example');
    await register(deps, 'Pat Renamed', 'pat@example.edu');
    expect((await stored(deps, 'pat@example.edu'))!.name).toBe('Pat Renamed');
    await setDepositor(deps, manager, 'pat@example.edu', 'any');
    await register(deps, 'Someone Else Entirely', 'pat@example.edu');
    expect((await stored(deps, 'pat@example.edu'))!.name).toBe('Pat Renamed');
    // A confirmed address is never sent another link.
    expect(deps.mailCheck.asked).toHaveLength(1);
  });

  it('still answers the same when the link cannot be asked for, and lets the person try again at once', async () => {
    const deps = open();
    const ask = deps.mailCheck.askToConfirm.bind(deps.mailCheck);
    deps.mailCheck.askToConfirm = async () => {
      throw new Error('The email service is not answering.');
    };
    expect((await post(deps, '/api/register', { name: 'Pat Example', email: 'pat@example.edu' })).status).toBe(200);
    expect(await stored(deps, 'pat@example.edu')).toMatchObject({ linkSentAt: null, links: [] });
    deps.mailCheck.askToConfirm = ask;
    await register(deps, 'Pat Example', 'pat@example.edu');
    expect(deps.mailCheck.asked).toEqual([{ address: 'pat@example.edu', again: true }]);
  });
});

describe('confirming their own address', () => {
  it('counts a person as confirmed once the email service reports the address as confirmed', async () => {
    const deps = open();
    await register(deps, 'Pat Example', 'pat@example.edu');
    expect((await listPeople(deps, manager)).people.find((p) => p.email === 'pat@example.edu')).toMatchObject({ state: 'waiting', depositor: null, manager: false });
    deps.mailCheck.confirmed.add('pat@example.edu');
    deps.clock.advance(HOUR);
    const view = await listPeople(deps, manager);
    expect(view.people.find((p) => p.email === 'pat@example.edu')).toMatchObject({ state: 'confirmed', name: 'Pat Example' });
    expect((await stored(deps, 'pat@example.edu'))!.verifiedAt).toBe('2026-12-11T16:30:00.000Z');
    // Confirmed is not access: nobody has given them a role.
    expect(await personAccess(deps, 'pat@example.edu')).toBeNull();
  });

  it('needs no link when the college domain as a whole is confirmed with the email service', async () => {
    const deps = open();
    deps.mailCheck.confirmed.add('example.edu');
    await register(deps, 'Pat Example', 'pat@example.edu');
    expect(deps.mailCheck.asked).toEqual([]);
    expect((await stored(deps, 'pat@example.edu'))!.verifiedAt).not.toBeNull();
  });

  it('asks the email service about only a few waiting people each time the list is opened', async () => {
    const deps = open();
    const total = CHECKS_PER_LIST + 2;
    for (let i = 0; i < total; i++) await register(deps, `Person ${i}`, `person${i}@example.edu`);
    const asked: string[] = [];
    const state = deps.mailCheck.state.bind(deps.mailCheck);
    deps.mailCheck.state = async (address) => {
      asked.push(address);
      return state(address);
    };
    deps.clock.advance(MINUTE);
    expect((await listPeople(deps, manager)).notChecked).toBe(2);
    expect(asked).toHaveLength(CHECKS_PER_LIST);
    // The next look starts with the ones it has gone longest without asking about.
    deps.clock.advance(MINUTE);
    await listPeople(deps, manager);
    expect(new Set(asked).size).toBe(total);
    // A confirmed person is never asked about again.
    for (let i = 0; i < total; i++) deps.mailCheck.confirmed.add(`person${i}@example.edu`);
    deps.clock.advance(MINUTE);
    await listPeople(deps, manager);
    deps.clock.advance(MINUTE);
    await listPeople(deps, manager);
    asked.length = 0;
    const view = await listPeople(deps, manager);
    expect(asked).toEqual([]);
    expect(view.notChecked).toBe(0);
    expect(view.people.filter((p) => p.state === 'confirmed')).toHaveLength(total);
  });

  it('stops asking about someone whose link ran out, until a new link is sent', async () => {
    const deps = open();
    await register(deps, 'Pat Example', 'pat@example.edu');
    const asked: string[] = [];
    const state = deps.mailCheck.state.bind(deps.mailCheck);
    deps.mailCheck.state = async (address) => {
      asked.push(address);
      return state(address);
    };
    deps.clock.advance(DAY + MINUTE);
    expect((await listPeople(deps, manager)).people[0]).toMatchObject({ email: 'pat@example.edu', state: 'link-ran-out' });
    expect(asked).toHaveLength(1);
    await listPeople(deps, manager);
    expect(asked).toHaveLength(1);
    // The records manager sends the link again: the person is waiting once more, and looked up again.
    await resendLink(deps, manager, 'pat@example.edu');
    expect(deps.mailCheck.asked.at(-1)).toEqual({ address: 'pat@example.edu', again: true });
    expect((await listPeople(deps, manager)).people.find((p) => p.email === 'pat@example.edu')!.state).toBe('waiting');
    expect(asked).toHaveLength(2);
  });

  it('leaves people waiting when the email service cannot be asked', async () => {
    const deps = open();
    await register(deps, 'Pat Example', 'pat@example.edu');
    await register(deps, 'Sam Example', 'sam2@example.edu');
    deps.mailCheck.unreadable.add('pat@example.edu').add('sam2@example.edu');
    const view = await listPeople(deps, manager);
    expect(view.notChecked).toBe(2);
    expect(view.people.filter((p) => p.state === 'waiting')).toHaveLength(2);
  });

  it('sends the link again only for someone on a list, and only for a records manager', async () => {
    const deps = open();
    await register(deps, 'Pat Example', 'pat@example.edu');
    expect((await refusal(resendLink(deps, staff, 'pat@example.edu'))).status).toBe(403);
    expect((await refusal(resendLink(deps, manager, 'stranger@example.edu'))).status).toBe(404);
    // An address on the records managers' own lists still works through the same route.
    deps.mailCheck.sandbox = true;
    await addAddress(deps, manager, 'notice', 'auditor@example.edu');
    await resendLink(deps, manager, 'auditor@example.edu');
    expect(deps.mailCheck.asked.at(-1)).toEqual({ address: 'auditor@example.edu', again: true });
  });
});

describe('roles, decided by a records manager', () => {
  it('gives a confirmed person the depositor role for chosen departments, with a log entry and one email', async () => {
    const deps = open();
    await confirmed(deps, 'pat@example.edu');
    await setDepositor(deps, manager, 'Pat@Example.edu', ['Student Life', 'Business Office', 'Business Office']);
    expect(await stored(deps, 'pat@example.edu')).toMatchObject({ depositor: ['Business Office', 'Student Life'], roleBy: 'records@example.edu' });
    expect(await personAccess(deps, 'pat@example.edu')).toEqual({ name: 'Pat Example', departments: ['Business Office', 'Student Life'] });
    expect(deps.mailer.sent).toHaveLength(1);
    expect(deps.mailer.sent[0]).toMatchObject({ to: ['pat@example.edu'], subject: 'You can now send records to the Example College records archive' });
    expect(deps.mailer.sent[0]!.text).toContain('for Business Office, Student Life');

    await setDepositor(deps, manager, 'pat@example.edu', 'any');
    expect(await personAccess(deps, 'pat@example.edu')).toEqual({ name: 'Pat Example', departments: 'any' });
    await setDepositor(deps, manager, 'pat@example.edu', null);
    expect(await personAccess(deps, 'pat@example.edu')).toBeNull();
    // Told once, when first given a role; a change or a removal sends nothing.
    expect(deps.mailer.sent).toHaveLength(1);
    expect(await audits(deps)).toEqual([
      { action: 'person.depositor', by: 'records@example.edu', detail: { email: 'pat@example.edu', was: null, now: ['Business Office', 'Student Life'] } },
      { action: 'person.depositor', by: 'records@example.edu', detail: { email: 'pat@example.edu', was: ['Business Office', 'Student Life'], now: 'any' } },
      { action: 'person.depositor', by: 'records@example.edu', detail: { email: 'pat@example.edu', was: 'any', now: null } },
    ]);
  });

  it('refuses a role for someone who has not confirmed, has not registered, or for a department that does not exist', async () => {
    const deps = open();
    await register(deps, 'Pat Example', 'pat@example.edu');
    const waiting = await refusal(setDepositor(deps, manager, 'pat@example.edu', 'any'));
    expect(waiting.status).toBe(409);
    expect(waiting.message).toContain('has not confirmed their email address yet');
    expect((await refusal(makeManager(deps, manager, 'pat@example.edu'))).status).toBe(409);
    expect((await refusal(setDepositor(deps, manager, 'stranger@example.edu', 'any'))).status).toBe(404);
    expect((await refusal(setDepositor(deps, manager, 'stranger@example.edu', null))).status).toBe(404);
    expect((await refusal(makeManager(deps, manager, 'stranger@example.edu'))).status).toBe(404);
    deps.mailCheck.confirmed.add('pat@example.edu');
    await listPeople(deps, manager);
    const unknown = await refusal(setDepositor(deps, manager, 'pat@example.edu', ['Business Office', 'No Such Office']));
    expect(unknown.status).toBe(400);
    expect(unknown.message).toBe('There is no department called "No Such Office" in the schedules.');
    expect((await stored(deps, 'pat@example.edu'))!.depositor).toBeNull();
    expect(deps.mailer.sent).toEqual([]);
  });

  it('is for records managers only, on the functions and on the routes', async () => {
    const deps = open();
    await setPasscode(deps, manager, 'Business Office', 'blue-kettle-42');
    await confirmed(deps, 'pat@example.edu');
    expect((await refusal(listPeople(deps, staff))).status).toBe(403);
    expect((await refusal(setDepositor(deps, staff, 'pat@example.edu', 'any'))).status).toBe(403);
    expect((await refusal(makeManager(deps, staff, 'pat@example.edu'))).status).toBe(403);
    const staffToken = await passcodeSignIn(deps, 'Business Office', 'blue-kettle-42', 'Sam Sample', 'sam@example.edu');
    const path = `/api/admin/people/${encodeURIComponent('pat@example.edu')}`;
    expect((await call(deps, 'GET', '/api/admin/people', staffToken)).status).toBe(403);
    expect((await call(deps, 'PUT', `${path}/depositor`, staffToken, { depositor: 'any' })).status).toBe(403);
    expect((await call(deps, 'POST', `${path}/manager`, staffToken)).status).toBe(403);
    expect((await handler({ method: 'GET', path: '/api/admin/people', headers: {}, query: {}, body: null }, deps)).status).toBe(401);
    // A depositor signed in with a code is staff too, and is kept out the same way.
    const personToken = await signedIn(deps, 'depositor@example.edu', 'any');
    expect((await call(deps, 'GET', '/api/admin/people', personToken)).status).toBe(403);
    expect((await call(deps, 'PUT', `${path}/depositor`, personToken, { depositor: 'any' })).status).toBe(403);
  });

  it('works through the page routes, with the address in the path', async () => {
    const deps = open();
    await setPasscode(deps, manager, 'manager', PASSCODE);
    await managerSignInStart(deps, PASSCODE, 'records@example.edu');
    const token = await managerSignInFinish(deps, 'records@example.edu', mailedCode(deps));
    expect((await post(deps, '/api/register', { name: 'Pat Example', email: 'pat@example.edu' })).status).toBe(200);
    deps.mailCheck.confirmed.add('pat@example.edu');
    const path = `/api/admin/people/${encodeURIComponent('pat@example.edu')}`;
    expect((await call(deps, 'PUT', `${path}/depositor`, token, { depositor: [] })).status).toBe(400);
    expect((await call(deps, 'PUT', `${path}/depositor`, token, { depositor: 'everything' })).status).toBe(400);
    // Still waiting until the list has been opened, which is what looks the address up.
    expect((await call(deps, 'PUT', `${path}/depositor`, token, { depositor: 'any' })).status).toBe(409);
    const view = JSON.parse((await call(deps, 'GET', '/api/admin/people', token)).body);
    expect(view.people.map((p: { email: string; state: string }) => [p.email, p.state])).toEqual([
      ['pat@example.edu', 'confirmed'],
      ['records@example.edu', 'not-registered'],
    ]);
    expect((await call(deps, 'PUT', `${path}/depositor`, token, { depositor: ['Business Office'] })).status).toBe(200);
    expect((await call(deps, 'POST', `${path}/manager`, token)).status).toBe(200);
    expect(await isManager(deps, 'pat@example.edu')).toBe(true);
  });
});

describe('the records manager role and the managers the install already had', () => {
  it('lists existing records managers beside the people who registered, with nothing moved or rewritten', async () => {
    // An install from before self-registration: its managers are in the stored list, and
    // nobody has registered. Turning registration on changes none of that.
    const deps = newDeps({ managerEmails: ['records@example.edu', 'second@example.edu'] });
    await setPasscode(deps, manager, 'manager', PASSCODE);
    expect(await isManager(deps, 'second@example.edu')).toBe(true);
    const before = await deps.index.query('managers');
    const later = { ...deps, config: { ...deps.config, selfRegistration: true } } as MemoryDeps;

    const view = await listPeople(later, manager);
    expect(view.people).toEqual([
      expect.objectContaining({ email: 'records@example.edu', manager: true, you: true, state: 'not-registered', registeredAt: null, depositor: null }),
      expect.objectContaining({ email: 'second@example.edu', manager: true, you: false, state: 'not-registered', registeredAt: null }),
    ]);
    expect(await deps.index.query('managers')).toEqual(before);
    expect(await everyone(later)).toEqual([]);

    // They sign in to the records manager page exactly as before: passcode, then emailed code.
    await managerSignInStart(later, PASSCODE, 'second@example.edu');
    const token = await managerSignInFinish(later, 'second@example.edu', mailedCode(later));
    expect(sessionFromToken(later, token)).toEqual({ role: 'manager', name: 'Records manager', email: 'second@example.edu', verified: true });
    expect((await call(later, 'GET', '/api/admin/managers', token)).status).toBe(200);
    expect((await call(later, 'GET', '/api/admin/people', token)).status).toBe(200);
  });

  it('makes a confirmed person a records manager by adding them to that same stored list', async () => {
    const deps = open();
    await setPasscode(deps, manager, 'manager', PASSCODE);
    await confirmed(deps, 'pat@example.edu');
    await makeManager(deps, manager, 'pat@example.edu');
    expect(await isManager(deps, 'pat@example.edu')).toBe(true);
    expect((await listManagers(deps, manager)).managers.map((m) => m.email).sort()).toEqual(['pat@example.edu', 'records@example.edu']);
    expect((await audits(deps)).at(-1)).toEqual({ action: 'manager.added', by: 'records@example.edu', detail: { email: 'pat@example.edu' } });
    expect((await listPeople(deps, manager)).people.find((p) => p.email === 'pat@example.edu')).toMatchObject({ manager: true, state: 'confirmed' });
    expect((await refusal(makeManager(deps, manager, 'pat@example.edu'))).status).toBe(409);

    // The new manager signs in to the records manager page the usual way.
    await managerSignInStart(deps, PASSCODE, 'pat@example.edu');
    const token = await managerSignInFinish(deps, 'pat@example.edu', mailedCode(deps));
    expect(sessionFromToken(deps, token)!.role).toBe('manager');
    // Taking the role away is done on the managers list, and counts at once.
    await removeAddress(deps, manager, 'manager', 'pat@example.edu');
    expect((await call(deps, 'GET', '/api/admin/people', token)).status).toBe(401);
    expect(await personAccess(deps, 'pat@example.edu')).toBeNull();
  });

  it('lets a records manager sign in on the staff page with a code alone, as staff for any department', async () => {
    const deps = open();
    await personSignInStart(deps, 'records@example.edu');
    const token = await personSignInFinish(deps, 'records@example.edu', mailedCode(deps));
    expect(sessionFromToken(deps, token)).toEqual({ role: 'staff', name: 'records@example.edu', email: 'records@example.edu', verified: true, person: true });
    // A code alone never opens the records manager page: that still needs the passcode too.
    expect((await call(deps, 'GET', '/api/admin/find', token)).status).toBe(403);
  });
});

describe('signing in with an emailed code', () => {
  it('signs a depositor in for their one department, marked verified', async () => {
    const deps = open();
    const token = await signedIn(deps, 'pat@example.edu', ['Business Office']);
    expect(deps.mailer.sent.at(-1)).toMatchObject({ to: ['pat@example.edu'], subject: 'Your sign-in code for the Example College records archive' });
    expect(sessionFromToken(deps, token)).toEqual({ role: 'staff', name: 'Pat Example', email: 'pat@example.edu', verified: true, person: true, department: 'Business Office' });
    const session = JSON.parse((await call(deps, 'GET', '/api/session', token)).body);
    expect(session).toEqual({ role: 'staff', name: 'Pat Example', email: 'pat@example.edu', verified: true, person: true, department: 'Business Office' });

    const opened = await call(deps, 'POST', '/api/deposits', token, depositInput());
    expect(opened.status).toBe(200);
    const deposit = (await deps.index.scan('deposit'))[0]!;
    expect(deposit.uploader).toEqual({ name: 'Pat Example', email: 'pat@example.edu', verified: true });
    expect((await call(deps, 'POST', '/api/deposits', token, depositInput({ department: 'Student Life', series: '300-02' }))).status).toBe(403);
  });

  it('lets a depositor for several departments choose among those, and no others', async () => {
    const deps = open();
    const token = await signedIn(deps, 'pat@example.edu', ['Business Office', 'Student Life']);
    expect(sessionFromToken(deps, token)).toMatchObject({ departments: ['Business Office', 'Student Life'] });
    expect(sessionFromToken(deps, token)).not.toHaveProperty('department');
    const schedules = JSON.parse((await call(deps, 'GET', '/api/schedules', token)).body);
    expect(schedules.departments.map((d: { name: string }) => d.name).sort()).toEqual(['Business Office', 'Student Life']);
    expect((await call(deps, 'POST', '/api/deposits', token, depositInput())).status).toBe(200);
    const other = (await deps.schedules()).departments.find((d) => !['Business Office', 'Student Life'].includes(d.name))!;
    const refused = await handler({ method: 'GET', path: '/api/deposits/summary', headers: { authorization: `Bearer ${token}` }, query: { department: other.name }, body: null }, deps);
    expect(refused.status).toBe(403);
  });

  it('lets a depositor for any department see and choose every department', async () => {
    const deps = open();
    const token = await signedIn(deps, 'pat@example.edu', 'any');
    const session = sessionFromToken(deps, token)!;
    expect(session).not.toHaveProperty('department');
    expect(session).not.toHaveProperty('departments');
    const schedules = JSON.parse((await call(deps, 'GET', '/api/schedules', token)).body);
    expect(schedules.departments).toHaveLength((await deps.schedules()).departments.length);
  });

  it('gives the same answer to an address with no role, and sends it nothing', async () => {
    const deps = open();
    await register(deps, 'Waiting Person', 'waiting@example.edu');
    await confirmed(deps, 'norole@example.edu');
    await confirmed(deps, 'depositor@example.edu');
    await setDepositor(deps, manager, 'depositor@example.edu', 'any');
    deps.mailer.sent.length = 0;
    const answers = [];
    for (const email of ['stranger@example.edu', 'waiting@example.edu', 'norole@example.edu', 'depositor@example.edu']) {
      answers.push(await post(deps, '/api/session/person/start', { email }));
    }
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(JSON.parse(answers[0]!.body)).toEqual({ sent: true });
    expect(deps.mailer.sent.map((m) => m.to)).toEqual([['depositor@example.edu']]);
    for (const email of ['stranger@example.edu', 'waiting@example.edu', 'norole@example.edu']) {
      expect((await post(deps, '/api/session/person/finish', { email, code: '123456' })).status).toBe(401);
    }
    expect((await post(deps, '/api/session/person/start', { email: 'pat@elsewhere.example' })).status).toBe(400);
  });

  it('gives the same answer when the code cannot be emailed, and the code is then worth nothing', async () => {
    const deps = open();
    await confirmed(deps, 'pat@example.edu');
    await setDepositor(deps, manager, 'pat@example.edu', 'any');
    deps.mailer.refuses.add('pat@example.edu');
    expect(await post(deps, '/api/session/person/start', { email: 'pat@example.edu' })).toEqual(await post(deps, '/api/session/person/start', { email: 'stranger@example.edu' }));
    expect(Number((await deps.index.get('signin#pcode#pat@example.edu', 'code'))!.until)).toBe(0);
  });

  it('takes a code once, for 10 minutes, and locks after 5 wrong tries', async () => {
    const deps = open();
    await confirmed(deps, 'pat@example.edu');
    await setDepositor(deps, manager, 'pat@example.edu', 'any');
    await personSignInStart(deps, 'pat@example.edu');
    const code = mailedCode(deps);
    await personSignInFinish(deps, 'pat@example.edu', code);
    expect((await refusal(personSignInFinish(deps, 'pat@example.edu', code))).status).toBe(401);

    deps.clock.advance(2 * MINUTE);
    await personSignInStart(deps, 'pat@example.edu');
    const late = mailedCode(deps);
    deps.clock.advance(11 * MINUTE);
    expect((await refusal(personSignInFinish(deps, 'pat@example.edu', late))).status).toBe(401);

    await personSignInStart(deps, 'pat@example.edu');
    const good = mailedCode(deps);
    const wrong = good === '000000' ? '000001' : '000000';
    for (let i = 0; i < 4; i++) expect((await refusal(personSignInFinish(deps, 'pat@example.edu', wrong))).status).toBe(401);
    expect((await refusal(personSignInFinish(deps, 'pat@example.edu', good))).status).toBe(429);
    expect((await refusal(personSignInStart(deps, 'pat@example.edu'))).status).toBe(429);
  });

  it('sends one address at most one code a minute and 5 an hour', async () => {
    const deps = open();
    await confirmed(deps, 'pat@example.edu');
    await setDepositor(deps, manager, 'pat@example.edu', 'any');
    deps.mailer.sent.length = 0;
    await personSignInStart(deps, 'pat@example.edu');
    const first = mailedCode(deps);
    await personSignInStart(deps, 'pat@example.edu');
    expect(deps.mailer.sent).toHaveLength(1);
    // The code already sent still works after a second ask that sent nothing.
    await personSignInFinish(deps, 'pat@example.edu', first);
    for (let i = 0; i < 8; i++) {
      deps.clock.advance(2 * MINUTE);
      await personSignInStart(deps, 'pat@example.edu');
    }
    expect(deps.mailer.sent).toHaveLength(CODES_PER_HOUR);
    deps.clock.advance(HOUR);
    await personSignInStart(deps, 'pat@example.edu');
    expect(deps.mailer.sent).toHaveLength(CODES_PER_HOUR + 1);
  });

  it('stops sending codes for the day once the limit for all addresses is spent, and says so to everyone alike', async () => {
    const deps = open();
    await confirmed(deps, 'pat@example.edu');
    await setDepositor(deps, manager, 'pat@example.edu', 'any');
    await deps.index.reserve(`counter#codes#${deps.clock.now().toISOString().slice(0, 10)}`, 'sent', PERSON_CODES_PER_DAY);
    deps.mailer.sent.length = 0;
    const known = await post(deps, '/api/session/person/start', { email: 'pat@example.edu' });
    expect(known.status).toBe(429);
    expect(await post(deps, '/api/session/person/start', { email: 'stranger@example.edu' })).toEqual(known);
    expect(deps.mailer.sent).toEqual([]);
    // The records manager's own sign-in code is not part of this limit.
    await setPasscode(deps, manager, 'manager', PASSCODE);
    await managerSignInStart(deps, PASSCODE, 'records@example.edu');
    expect(deps.mailer.sent).toHaveLength(1);
  });

  it('keeps a person code and a records manager code apart: neither stands in for the other', async () => {
    const deps = open();
    await setPasscode(deps, manager, 'manager', PASSCODE);
    await personSignInStart(deps, 'records@example.edu');
    const personCode = mailedCode(deps);
    // Without the records manager passcode, a code from the staff page opens nothing more.
    expect((await refusal(managerSignInFinish(deps, 'records@example.edu', personCode))).status).toBe(401);
    await managerSignInStart(deps, PASSCODE, 'records@example.edu');
    const managerCode = mailedCode(deps);
    expect((await refusal(personSignInFinish(deps, 'records@example.edu', managerCode))).status).toBe(401);
    expect(sessionFromToken(deps, await managerSignInFinish(deps, 'records@example.edu', managerCode))!.role).toBe('manager');
  });

  it('reads the role again on every request: a change or a removal counts at once', async () => {
    const deps = open();
    const token = await signedIn(deps, 'pat@example.edu', ['Business Office']);
    await setDepositor(deps, manager, 'pat@example.edu', ['Student Life']);
    expect(JSON.parse((await call(deps, 'GET', '/api/session', token)).body).department).toBe('Student Life');
    expect((await call(deps, 'POST', '/api/deposits', token, depositInput())).status).toBe(403);
    await setDepositor(deps, manager, 'pat@example.edu', null);
    expect((await call(deps, 'GET', '/api/session', token)).status).toBe(401);
    expect((await call(deps, 'POST', '/api/deposits', token, depositInput())).status).toBe(401);
    // And they cannot get a new code.
    deps.mailer.sent.length = 0;
    deps.clock.advance(2 * MINUTE);
    await personSignInStart(deps, 'pat@example.edu');
    expect(deps.mailer.sent).toEqual([]);
  });

  it('ends with the setting: an install that turns registration off refuses the sign-ins it gave', async () => {
    const deps = open();
    const token = await signedIn(deps, 'pat@example.edu', 'any');
    const off = { ...deps, config: { ...deps.config, selfRegistration: false } } as MemoryDeps;
    expect((await call(off, 'GET', '/api/session', token)).status).toBe(401);
    // The people and their roles stay stored, and count again when it is turned back on.
    expect((await call(deps, 'GET', '/api/session', token)).status).toBe(200);
  });

  it('does not let a token be turned into a role by changing what it says', async () => {
    const deps = open();
    const token = await signedIn(deps, 'pat@example.edu', ['Business Office']);
    const [payload] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')), role: 'manager' })).toString('base64url');
    expect((await call(deps, 'GET', '/api/session', `${forged}.${token.split('.')[1]}`)).status).toBe(401);
  });
});

describe('department passcodes beside self-registration', () => {
  it('keep working as before when registration is on', async () => {
    const deps = open();
    await setPasscode(deps, manager, 'Business Office', 'blue-kettle-42');
    const token = await passcodeSignIn(deps, 'Business Office', 'blue-kettle-42', 'Sam Sample', 'sam@example.edu');
    expect(sessionFromToken(deps, token)).toEqual({ role: 'staff', name: 'Sam Sample', email: 'sam@example.edu', verified: false, department: 'Business Office' });
    expect((await call(deps, 'POST', '/api/deposits', token, depositInput())).status).toBe(200);
    // A passcode sign-in is still not proof of the address, and is not a role.
    expect(await personAccess(deps, 'sam@example.edu')).toBeNull();
  });
});
