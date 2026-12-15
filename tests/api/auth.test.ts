import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { handler } from '../../src/api/http';
import {
  managerSignInFinish,
  managerSignInStart,
  passcodeSignIn,
  sessionFromClaims,
  sessionFromToken,
  setPasscode,
} from '../../src/api/auth';
import type { MemoryDeps } from '../../src/api/memory';
import { ApiError } from '../../src/api/ports';
import { manager, newDeps, staff } from './helpers';

const DEPARTMENT_PASSCODE = 'blue-kettle-42';
const MANAGER_PASSCODE = 'a long records passcode';
const MINUTE = 60 * 1000;

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error('Expected the call to be refused.');
}

async function ready(): Promise<MemoryDeps> {
  const deps = newDeps();
  await setPasscode(deps, manager, 'Business Office', DEPARTMENT_PASSCODE);
  await setPasscode(deps, manager, 'Student Life', DEPARTMENT_PASSCODE);
  await setPasscode(deps, manager, 'manager', MANAGER_PASSCODE);
  return deps;
}

function mailedCode(deps: MemoryDeps): string {
  const text = deps.mailer.sent.at(-1)!.text;
  return /\b(\d{6})\b/.exec(text)![1]!;
}

describe('department passcodes', () => {
  it('signs a staff member in for their department only, marked not verified', async () => {
    const deps = await ready();
    const token = await passcodeSignIn(deps, 'Business Office', DEPARTMENT_PASSCODE, ' Sam Sample ', 'Sam@Example.edu');
    expect(sessionFromToken(deps, token)).toEqual({
      role: 'staff',
      name: 'Sam Sample',
      email: 'sam@example.edu',
      verified: false,
      department: 'Business Office',
    });
  });

  it('stores passcodes hashed, with a salt of their own', async () => {
    const deps = await ready();
    const items = await deps.index.scan('passcode');
    expect(items).toHaveLength(3);
    expect(JSON.stringify(items)).not.toContain(DEPARTMENT_PASSCODE);
    expect(JSON.stringify(items)).not.toContain(MANAGER_PASSCODE);
    const [a, b] = items.filter((i) => i.pk !== 'passcode#manager');
    expect(a!.salt).not.toBe(b!.salt);
    expect(a!.hash).not.toBe(b!.hash);
    expect(String(a!.hash)).toMatch(/^[0-9a-f]{128}$/);
  });

  it('gives the same answer for a wrong passcode and an unknown department', async () => {
    const deps = await ready();
    const wrong = await refusal(passcodeSignIn(deps, 'Business Office', 'not-the-passcode', 'Sam', 'sam@example.edu'));
    const unknown = await refusal(passcodeSignIn(deps, 'No Such Office', DEPARTMENT_PASSCODE, 'Sam', 'sam@example.edu'));
    const unset = await refusal(passcodeSignIn(deps, "Dean's Office", DEPARTMENT_PASSCODE, 'Sam', 'sam@example.edu'));
    expect([wrong.status, unknown.status, unset.status]).toEqual([401, 401, 401]);
    expect(new Set([wrong.message, unknown.message, unset.message]).size).toBe(1);
  });

  it('refuses the sixth try after five wrong ones, even with the right passcode, for 15 minutes', async () => {
    const deps = await ready();
    for (let i = 0; i < 5; i++) {
      expect((await refusal(passcodeSignIn(deps, 'Business Office', 'wrong-passcode', 'Sam', 'sam@example.edu'))).status).toBe(401);
    }
    const sixth = await refusal(passcodeSignIn(deps, 'Business Office', DEPARTMENT_PASSCODE, 'Sam', 'sam@example.edu'));
    expect(sixth.status).toBe(429);
    // Another department is not affected.
    await passcodeSignIn(deps, 'Student Life', DEPARTMENT_PASSCODE, 'Sam', 'sam@example.edu');
    deps.clock.advance(14 * MINUTE);
    expect((await refusal(passcodeSignIn(deps, 'Business Office', DEPARTMENT_PASSCODE, 'Sam', 'sam@example.edu'))).status).toBe(429);
    deps.clock.advance(2 * MINUTE);
    await passcodeSignIn(deps, 'Business Office', DEPARTMENT_PASSCODE, 'Sam', 'sam@example.edu');
  });

  it('does not lock after wrong tries spread over more than 15 minutes', async () => {
    const deps = await ready();
    for (let i = 0; i < 8; i++) {
      await refusal(passcodeSignIn(deps, 'Business Office', 'wrong-passcode', 'Sam', 'sam@example.edu'));
      deps.clock.advance(4 * MINUTE);
    }
    await passcodeSignIn(deps, 'Business Office', DEPARTMENT_PASSCODE, 'Sam', 'sam@example.edu');
  });

  it('is not offered when the college uses its own sign-in', async () => {
    const deps = newDeps({ signInMode: 'college' });
    expect((await refusal(passcodeSignIn(deps, 'Business Office', DEPARTMENT_PASSCODE, 'Sam', 'sam@example.edu'))).status).toBe(404);
  });
});

describe('session tokens', () => {
  it('refuses a token that was changed, signed with another secret, or is not a token', async () => {
    const deps = await ready();
    const token = await passcodeSignIn(deps, 'Business Office', DEPARTMENT_PASSCODE, 'Sam', 'sam@example.edu');
    const [payload, signature] = token.split('.') as [string, string];
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), role: 'manager' }),
    ).toString('base64url');
    expect(sessionFromToken(deps, `${forged}.${signature}`)).toBeNull();
    expect(sessionFromToken(deps, `${payload}.${signature.slice(0, -2)}xx`)).toBeNull();
    expect(sessionFromToken(deps, payload)).toBeNull();
    expect(sessionFromToken(deps, '')).toBeNull();
    expect(sessionFromToken(deps, 'a.b.c')).toBeNull();
    const other = { ...deps, config: { ...deps.config, signingSecret: 'another-secret-entirely' } };
    expect(sessionFromToken(other, token)).toBeNull();
    expect(sessionFromToken(deps, token)).not.toBeNull();
  });

  it('expires after 8 hours', async () => {
    const deps = await ready();
    const token = await passcodeSignIn(deps, 'Business Office', DEPARTMENT_PASSCODE, 'Sam', 'sam@example.edu');
    deps.clock.advance(8 * 60 * MINUTE - 1000);
    expect(sessionFromToken(deps, token)).not.toBeNull();
    deps.clock.advance(2000);
    expect(sessionFromToken(deps, token)).toBeNull();
  });
});

describe('records manager sign-in', () => {
  it('needs the passcode and then a one-time code sent by email', async () => {
    const deps = await ready();
    await managerSignInStart(deps, MANAGER_PASSCODE, 'Records@example.edu');
    expect(deps.mailer.sent).toHaveLength(1);
    expect(deps.mailer.sent[0]!.to).toEqual(['records@example.edu']);
    const token = await managerSignInFinish(deps, 'records@example.edu', mailedCode(deps));
    expect(sessionFromToken(deps, token)).toEqual({
      role: 'manager',
      name: 'Records manager',
      email: 'records@example.edu',
      verified: true,
    });
  });

  it('gives the same answer for a wrong passcode and an address that is not a records manager', async () => {
    const deps = await ready();
    const wrong = await refusal(managerSignInStart(deps, 'not the right passcode', 'records@example.edu'));
    const stranger = await refusal(managerSignInStart(deps, MANAGER_PASSCODE, 'someone@example.edu'));
    expect([wrong.status, stranger.status]).toEqual([401, 401]);
    expect(wrong.message).toBe(stranger.message);
    expect(deps.mailer.sent).toEqual([]);
  });

  it('never lets a department passcode open the records manager part', async () => {
    const deps = await ready();
    expect((await refusal(managerSignInStart(deps, DEPARTMENT_PASSCODE, 'records@example.edu'))).status).toBe(401);
    const token = await passcodeSignIn(deps, 'Business Office', DEPARTMENT_PASSCODE, 'Records', 'records@example.edu');
    expect(sessionFromToken(deps, token)!.role).toBe('staff');
  });

  it('refuses a wrong code, and a right code used twice', async () => {
    const deps = await ready();
    await managerSignInStart(deps, MANAGER_PASSCODE, 'records@example.edu');
    const code = mailedCode(deps);
    const wrongCode = code === '000000' ? '000001' : '000000';
    expect((await refusal(managerSignInFinish(deps, 'records@example.edu', wrongCode))).status).toBe(401);
    await managerSignInFinish(deps, 'records@example.edu', code);
    expect((await refusal(managerSignInFinish(deps, 'records@example.edu', code))).status).toBe(401);
  });

  it('gives one session when the same code arrives twice at once', async () => {
    const deps = await ready();
    await managerSignInStart(deps, MANAGER_PASSCODE, 'records@example.edu');
    const code = mailedCode(deps);
    const results = await Promise.allSettled([
      managerSignInFinish(deps, 'records@example.edu', code),
      managerSignInFinish(deps, 'records@example.edu', code),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('refuses a code after 10 minutes', async () => {
    const deps = await ready();
    await managerSignInStart(deps, MANAGER_PASSCODE, 'records@example.edu');
    const code = mailedCode(deps);
    deps.clock.advance(10 * MINUTE + 1000);
    expect((await refusal(managerSignInFinish(deps, 'records@example.edu', code))).status).toBe(401);
  });

  it('locks an address after five wrong codes', async () => {
    const deps = await ready();
    await managerSignInStart(deps, MANAGER_PASSCODE, 'records@example.edu');
    const code = mailedCode(deps);
    const wrongCode = code === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i++) await refusal(managerSignInFinish(deps, 'records@example.edu', wrongCode));
    expect((await refusal(managerSignInFinish(deps, 'records@example.edu', code))).status).toBe(429);
    expect((await refusal(managerSignInStart(deps, MANAGER_PASSCODE, 'records@example.edu'))).status).toBe(429);
  });

  it('lets the first records manager choose the passcode, proved by the emailed code', async () => {
    const deps = newDeps();
    expect((await refusal(managerSignInStart(deps, 'chosen at first sign-in', 'someone@example.edu'))).status).toBe(401);
    expect((await refusal(managerSignInStart(deps, 'short', 'records@example.edu'))).status).toBe(400);
    await managerSignInStart(deps, 'chosen at first sign-in', 'records@example.edu');
    expect(await deps.index.scan('passcode')).toEqual([]);
    const token = await managerSignInFinish(deps, 'records@example.edu', mailedCode(deps));
    expect(sessionFromToken(deps, token)!.role).toBe('manager');
    expect((await refusal(managerSignInStart(deps, 'some other passcode', 'records@example.edu'))).status).toBe(401);
    await managerSignInStart(deps, 'chosen at first sign-in', 'records@example.edu');
  });

  describe('when the code cannot be emailed', () => {
    function failingMail(deps: MemoryDeps): string[] {
      const tried: string[] = [];
      deps.mailer.send = async (to) => {
        tried.push(...to);
        throw Object.assign(new Error('Email address is not verified.'), { name: 'MessageRejected' });
      };
      return tried;
    }

    it('says so in plain words, sends the person to whoever installed the archive, and saves no passcode', async () => {
      const deps = newDeps();
      const tried = failingMail(deps);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => logged.mockRestore());
      const error = await refusal(managerSignInStart(deps, 'chosen at first sign-in', 'Records@example.edu'));
      expect(error.status).toBe(503);
      expect(error.message).toContain('records@example.edu');
      expect(error.message).toMatch(/could not be emailed/);
      expect(error.message).toMatch(/whoever installed the archive/);
      expect(error.message).not.toMatch(/MessageRejected|not verified|SES/);
      expect(tried).toEqual(['records@example.edu']);
      expect(logged).toHaveBeenCalled();

      // No passcode was saved, and the code that was never sent cannot be used.
      expect(await deps.index.scan('passcode')).toEqual([]);
      const item = await deps.index.get('signin#code#records@example.edu', 'code');
      expect(item?.pending ?? null).toBeNull();
      for (let n = 0; n < 3; n++) {
        expect((await refusal(managerSignInFinish(deps, 'records@example.edu', String(n).padStart(6, '0')))).status).toBe(401);
      }
      expect(await deps.index.scan('passcode')).toEqual([]);
    });

    it('still answers a wrong address the same as before, without trying to send', async () => {
      const deps = await ready();
      const tried = failingMail(deps);
      const stranger = await refusal(managerSignInStart(deps, MANAGER_PASSCODE, 'someone@example.edu'));
      const wrong = await refusal(managerSignInStart(deps, 'not the right passcode', 'records@example.edu'));
      expect([stranger.status, wrong.status]).toEqual([401, 401]);
      expect(stranger.message).toBe(wrong.message);
      expect(tried).toEqual([]);
    });

    it('answers the page with the same plain words', async () => {
      const deps = newDeps();
      failingMail(deps);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => logged.mockRestore());
      const result = await handler(
        {
          method: 'POST',
          path: '/api/session/manager/start',
          headers: {},
          query: {},
          body: JSON.stringify({ email: 'records@example.edu', passcode: 'chosen at first sign-in' }),
        },
        deps,
      );
      expect(result.status).toBe(503);
      expect(JSON.parse(result.body).error).toMatch(/could not be emailed to records@example\.edu/);
    });
  });
});

describe('setPasscode', () => {
  it('is for the records manager only', async () => {
    const deps = newDeps();
    expect((await refusal(setPasscode(deps, staff, 'Business Office', DEPARTMENT_PASSCODE))).status).toBe(403);
    expect(await deps.index.scan('passcode')).toEqual([]);
  });

  it('refuses a short passcode and a department that is not in the schedules', async () => {
    const deps = newDeps();
    expect((await refusal(setPasscode(deps, manager, 'Business Office', 'short'))).status).toBe(400);
    expect((await refusal(setPasscode(deps, manager, 'manager', 'eleven char'))).status).toBe(400);
    expect((await refusal(setPasscode(deps, manager, 'No Such Office', DEPARTMENT_PASSCODE))).status).toBe(400);
  });

  it('replaces the old passcode', async () => {
    const deps = await ready();
    await setPasscode(deps, manager, 'Business Office', 'green-teapot-77');
    expect((await refusal(passcodeSignIn(deps, 'Business Office', DEPARTMENT_PASSCODE, 'Sam', 'sam@example.edu'))).status).toBe(401);
    await passcodeSignIn(deps, 'Business Office', 'green-teapot-77', 'Sam', 'sam@example.edu');
  });
});

describe('the college email domain in passcode mode', () => {
  const TRICKS = ['sam@elsewhere.example', 'sam@sub.example.edu', 'sam@example.edu.evil.example', 'sam@evil.example@example.edu'];

  it('refuses a department sign-in from outside the domain, naming the domain, before the passcode is looked at', async () => {
    const deps = await ready();
    for (const address of TRICKS) {
      const refused = await refusal(passcodeSignIn(deps, 'Business Office', DEPARTMENT_PASSCODE, 'Sam', address));
      expect(refused.status, address).toBe(400);
      expect(refused.message).toBe('Use your example.edu email address.');
    }
    // A wrong domain is not a guess at the passcode: it does not count towards the lock.
    for (let i = 0; i < 6; i++) await refusal(passcodeSignIn(deps, 'Business Office', 'wrong', 'Sam', 'sam@elsewhere.example'));
    await passcodeSignIn(deps, 'Business Office', DEPARTMENT_PASSCODE, 'Sam', 'Sam@Example.edu');
    // The passcode is still needed, and a wrong one gets the same refusal as before.
    const wrong = await refusal(passcodeSignIn(deps, 'Business Office', 'wrong', 'Sam', 'sam@example.edu'));
    expect(wrong.status).toBe(401);
    expect(wrong.message).toBe('That department or passcode is not right.');
    // Still not proof the person owns the address.
    const token = await passcodeSignIn(deps, 'Business Office', DEPARTMENT_PASSCODE, 'Sam', 'sam@example.edu');
    expect(sessionFromToken(deps, token)!.verified).toBe(false);
  });

  it('refuses a records manager sign-in from outside the domain, even for a listed address', async () => {
    const deps = newDeps({ managerEmails: ['records@example.edu', 'records@elsewhere.example'] });
    await setPasscode(deps, manager, 'manager', MANAGER_PASSCODE);
    for (const address of [...TRICKS, 'records@elsewhere.example']) {
      const refused = await refusal(managerSignInStart(deps, MANAGER_PASSCODE, address));
      expect(refused.status, address).toBe(400);
      expect(refused.message).toBe('Use your example.edu email address.');
      expect((await refusal(managerSignInFinish(deps, address, '123456'))).status).toBe(400);
    }
    expect(deps.mailer.sent).toEqual([]);
    await managerSignInStart(deps, MANAGER_PASSCODE, 'records@example.edu');
    expect(deps.mailer.sent).toHaveLength(1);
  });

  it('takes any address when no domain is set, as before', async () => {
    const deps = newDeps({ allowedEmailDomain: '', managerEmails: ['records@elsewhere.example'] });
    await setPasscode(deps, manager, 'Business Office', DEPARTMENT_PASSCODE);
    await setPasscode(deps, manager, 'manager', MANAGER_PASSCODE);
    await passcodeSignIn(deps, 'Business Office', DEPARTMENT_PASSCODE, 'Sam', 'sam@elsewhere.example');
    await managerSignInStart(deps, MANAGER_PASSCODE, 'records@elsewhere.example');
    expect(deps.mailer.sent).toHaveLength(1);
  });

  it('tells the page the domain, so it can say so and check before sending', async () => {
    const config = async (deps: MemoryDeps) => JSON.parse((await handler({ method: 'GET', path: '/api/config', headers: {}, query: {}, body: null }, deps)).body);
    expect((await config(newDeps())).allowedEmailDomain).toBe('example.edu');
    expect((await config(newDeps({ allowedEmailDomain: '' }))).allowedEmailDomain).toBe('');
  });
});

describe('college sign-in', () => {
  const college = () => newDeps({ signInMode: 'college' });

  it('refuses the "@" tricks too, through the same check', () => {
    const deps = college();
    expect(sessionFromClaims(deps, { email: 'sam@evil.example@example.edu' }, false)).toBeNull();
    expect(sessionFromClaims(deps, { email: 'sam@example.edu.evil.example' }, false)).toBeNull();
  });

  it('takes name and email from the account, verified, for any department', () => {
    expect(sessionFromClaims(college(), { email: 'Sam@Example.edu', name: 'Sam Sample', email_verified: true }, false)).toEqual({
      role: 'staff',
      name: 'Sam Sample',
      email: 'sam@example.edu',
      verified: true,
    });
  });

  it('lets in only addresses in the college domain', () => {
    const deps = college();
    expect(sessionFromClaims(deps, { email: 'sam@elsewhere.example' }, false)).toBeNull();
    expect(sessionFromClaims(deps, { email: 'sam@not-example.edu' }, false)).toBeNull();
    expect(sessionFromClaims(deps, { email: 'sam@example.edu.elsewhere.example' }, false)).toBeNull();
    expect(sessionFromClaims(deps, { email: 'sam@sub.example.edu' }, false)).toBeNull();
    expect(sessionFromClaims(deps, { name: 'No Email' }, false)).toBeNull();
    expect(sessionFromClaims(deps, { email: 42 }, false)).toBeNull();
    expect(sessionFromClaims(deps, { email: 'sam@example.edu', email_verified: false }, false)).toBeNull();
    expect(sessionFromClaims(deps, { email: 'sam@example.edu', email_verified: 'false' }, false)).toBeNull();
  });

  it('gives the records manager role only when told the address is a manager', () => {
    const deps = college();
    expect(sessionFromClaims(deps, { email: 'records@example.edu' }, true)!.role).toBe('manager');
    expect(sessionFromClaims(deps, { email: 'sam@example.edu', role: 'manager', 'custom:role': 'manager' }, false)!.role).toBe('staff');
    const outside = newDeps({ signInMode: 'college', managerEmails: ['records@elsewhere.example'] });
    expect(sessionFromClaims(outside, { email: 'records@elsewhere.example' }, true)).toBeNull();
  });

  it('keeps out anyone not on the deposit list, when there is one', () => {
    const deps = newDeps({ signInMode: 'college', depositorEmails: ['Sam@example.edu'] });
    expect(sessionFromClaims(deps, { email: 'sam@example.edu' }, false)!.role).toBe('staff');
    expect(sessionFromClaims(deps, { email: 'student@example.edu' }, false)).toBeNull();
    expect(sessionFromClaims(deps, { email: 'records@example.edu' }, true)!.role).toBe('manager');
  });
});
