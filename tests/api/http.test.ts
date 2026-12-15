import { describe, expect, it } from 'vitest';
import { setPasscode } from '../../src/api/auth';
import { handler, type ApiEvent } from '../../src/api/http';
import { memoryDeps, type MemoryDeps } from '../../src/api/memory';
import { ApiError } from '../../src/api/ports';
import { depositInput, manager, newDeps, sampleSchedules } from './helpers';

const PASSCODE = 'blue-kettle-42';
const MANAGER_PASSCODE = 'a long records passcode';

interface CallOptions {
  token?: string;
  body?: unknown;
  rawBody?: string;
  query?: Record<string, string>;
  claims?: Record<string, unknown>;
}

async function call(deps: MemoryDeps, method: string, path: string, options: CallOptions = {}) {
  const event: ApiEvent = {
    method,
    path,
    headers: options.token ? { authorization: `Bearer ${options.token}` } : {},
    query: options.query ?? {},
    body: options.rawBody ?? (options.body === undefined ? null : JSON.stringify(options.body)),
    claims: options.claims,
  };
  const result = await handler(event, deps);
  return { status: result.status, body: result.body ? JSON.parse(result.body) : null, headers: result.headers };
}

async function ready(): Promise<MemoryDeps> {
  const deps = newDeps();
  await setPasscode(deps, manager, 'Business Office', PASSCODE);
  await setPasscode(deps, manager, 'Student Life', PASSCODE);
  await setPasscode(deps, manager, 'manager', MANAGER_PASSCODE);
  return deps;
}

async function staffToken(deps: MemoryDeps, department = 'Business Office'): Promise<string> {
  const result = await call(deps, 'POST', '/session', {
    body: { department, passcode: PASSCODE, name: 'Sam Sample', email: 'sam@example.edu' },
  });
  expect(result.status).toBe(200);
  return result.body.token;
}

async function managerToken(deps: MemoryDeps, name?: string): Promise<string> {
  const start = await call(deps, 'POST', '/session/manager/start', {
    body: { email: 'records@example.edu', passcode: MANAGER_PASSCODE },
  });
  expect(start.status).toBe(200);
  const code = /\b(\d{6})\b/.exec(deps.mailer.sent.at(-1)!.text)![1];
  const finish = await call(deps, 'POST', '/session/manager/finish', {
    body: { email: 'records@example.edu', code, ...(name === undefined ? {} : { name }) },
  });
  expect(finish.status).toBe(200);
  return finish.body.token;
}

describe('public routes', () => {
  it('gives the page its settings without any secret', async () => {
    const deps = await ready();
    const result = await call(deps, 'GET', '/config');
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      college: 'Example College',
      signInMode: 'passcode',
      fiscalYearStartMonth: 7,
      currentFy: 2027,
      earliestYearFloor: 10,
      maxFiles: 500,
    });
    expect(JSON.stringify(result.body)).not.toContain(deps.config.signingSecret);
    expect(JSON.stringify(result.body)).not.toContain('records@example.edu');
    expect(result.headers['cache-control']).toBe('no-store');
  });

  it('answers under /api as well', async () => {
    expect((await call(await ready(), 'GET', '/api/config')).status).toBe(200);
  });

  it('answers 404 for a route that does not exist', async () => {
    const deps = await ready();
    expect((await call(deps, 'GET', '/nothing-here')).status).toBe(404);
    expect((await call(deps, 'DELETE', '/config')).status).toBe(404);
    expect((await call(deps, 'GET', '/nothing-here', { token: await staffToken(deps) })).status).toBe(404);
  });

  it('gives the same answer for a wrong passcode and an unknown department', async () => {
    const deps = await ready();
    const body = { passcode: 'wrong-passcode', name: 'Sam', email: 'sam@example.edu' };
    const wrong = await call(deps, 'POST', '/session', { body: { ...body, department: 'Business Office' } });
    const unknown = await call(deps, 'POST', '/session', { body: { ...body, department: 'No Such Office' } });
    expect(wrong.status).toBe(401);
    expect(unknown).toEqual(wrong);
  });

  it('still takes only the department name exactly as the schedules write it at sign-in', async () => {
    const deps = await ready();
    const body = { passcode: PASSCODE, name: 'Sam', email: 'sam@example.edu' };
    const exact = await call(deps, 'POST', '/session', { body: { ...body, department: 'Business Office' } });
    expect(exact.status).toBe(200);
    const otherCase = await call(deps, 'POST', '/session', { body: { ...body, department: 'business office' } });
    expect(otherCase.status).toBe(401);
    expect(otherCase.body.error).toBe('That department or passcode is not right.');
  });
});

describe('the list of departments', () => {
  it('gives the department names in alphabetical order to anyone, and nothing else', async () => {
    const deps = await ready();
    const result = await call(deps, 'GET', '/departments');
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ departments: ['Business Office', "Dean's Office", 'Student Life'] });
    expect(result.headers['cache-control']).toBe('no-store');
    expect((await call(deps, 'GET', '/api/departments')).body).toEqual(result.body);
  });

  it('sorts names that arrive out of order', async () => {
    const schedules = sampleSchedules();
    const deps = memoryDeps({ ...schedules, departments: [...schedules.departments].reverse() });
    expect((await call(deps, 'GET', '/departments')).body.departments).toEqual(['Business Office', "Dean's Office", 'Student Life']);
  });

  it('gives an empty list when no schedules are loaded', async () => {
    const deps = newDeps();
    deps.schedules = async () => {
      throw new ApiError(503, 'The records schedules have not been loaded yet. Ask the records manager.');
    };
    const result = await call(deps, 'GET', '/departments');
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ departments: [] });
  });

  it('answers in college sign-in mode too, with no account', async () => {
    const deps = newDeps({ signInMode: 'college', signIn: { domain: 'signin.example.edu', clientId: 'client' } });
    expect((await call(deps, 'GET', '/departments')).body.departments).toHaveLength(3);
  });
});

describe('sessions', () => {
  it('refuses a missing, changed or expired token with 401', async () => {
    const deps = await ready();
    const token = await staffToken(deps);
    expect((await call(deps, 'GET', '/schedules')).status).toBe(401);
    expect((await call(deps, 'GET', '/schedules', { token: `${token}x` })).status).toBe(401);
    expect((await call(deps, 'GET', '/schedules', { token })).status).toBe(200);
    deps.clock.advance(8 * 60 * 60 * 1000 + 1000);
    const expired = await call(deps, 'GET', '/schedules', { token });
    expect(expired.status).toBe(401);
    expect(expired.body.error).toMatch(/sign in/i);
  });

  it('shows a department session only its own department', async () => {
    const deps = await ready();
    const result = await call(deps, 'GET', '/schedules', { token: await staffToken(deps) });
    expect(result.body.departments.map((d: { name: string }) => d.name)).toEqual(['Business Office']);
    expect(result.body.series).toEqual([]);
    expect(JSON.stringify(result.body)).not.toContain('liaison.');
    const session = await call(deps, 'GET', '/session', { token: await staffToken(deps) });
    expect(session.body).toMatchObject({ role: 'staff', department: 'Business Office', verified: false });
  });

  it('signs the records manager in with passcode and emailed code', async () => {
    const deps = await ready();
    const token = await managerToken(deps);
    const session = await call(deps, 'GET', '/session', { token });
    expect(session.body).toMatchObject({ role: 'manager', email: 'records@example.edu' });
    const schedules = await call(deps, 'GET', '/schedules', { token });
    expect(schedules.body.departments).toHaveLength(3);
    expect(schedules.body.series).toHaveLength(12);
  });

  it('keeps the name the records manager gives at sign-in, and a plain one when none is given', async () => {
    const deps = await ready();
    const named = await call(deps, 'GET', '/session', { token: await managerToken(deps, '  Robin Example ') });
    expect(named.body).toMatchObject({ role: 'manager', name: 'Robin Example', email: 'records@example.edu', verified: true });
    const plain = await call(deps, 'GET', '/session', { token: await managerToken(deps) });
    expect(plain.body).toMatchObject({ role: 'manager', name: 'Records manager' });
  });
});

describe('the records manager depositing', () => {
  async function depositAsManager(deps: MemoryDeps, auth: CallOptions) {
    const summary = await call(deps, 'GET', '/deposits/summary', { ...auth, query: { department: 'Student Life' } });
    expect(summary.status).toBe(200);
    const opened = await call(deps, 'POST', '/deposits', {
      ...auth,
      body: depositInput({ department: 'Student Life', series: '330-02' }),
    });
    expect(opened.status).toBe(200);
    return deps.index.get(`deposit#${opened.body.depositId}`, 'deposit');
  }

  it('deposits for any department with a passcode sign-in, under the manager own name and address', async () => {
    const deps = await ready();
    const item = await depositAsManager(deps, { token: await managerToken(deps, 'Robin Example') });
    expect(item).toMatchObject({
      department: 'Student Life',
      uploader: { name: 'Robin Example', email: 'records@example.edu', verified: true },
    });
  });

  it('deposits for any department with the college sign-in', async () => {
    const deps = newDeps({
      signInMode: 'college',
      signIn: { domain: 'signin.example.edu', clientId: 'client' },
      depositorEmails: ['sam@example.edu'],
    });
    const claims = { email: 'records@example.edu', name: 'Robin Example', email_verified: true };
    expect((await call(deps, 'GET', '/session', { claims })).body.role).toBe('manager');
    const item = await depositAsManager(deps, { claims });
    expect(item).toMatchObject({
      department: 'Student Life',
      uploader: { name: 'Robin Example', email: 'records@example.edu', verified: true },
    });
  });
});

describe('roles', () => {
  it('refuses a staff session on every /admin route with 403, whether or not the route exists', async () => {
    const deps = await ready();
    const token = await staffToken(deps);
    const routes: [string, string][] = [
      ['GET', '/admin/find'],
      ['POST', '/admin/holds'],
      ['DELETE', '/admin/holds/abc'],
      ['POST', '/admin/deposits/20261211T153000Z-0000/void'],
      ['PUT', '/admin/deposits/20261211T153000Z-0000/disposition'],
      ['GET', '/admin/due'],
      ['GET', '/admin/export'],
      ['PUT', '/admin/schedules'],
      ['PUT', '/admin/passcodes'],
      ['POST', '/admin/retrievals'],
      ['GET', '/admin/retrievals/abc'],
      ['GET', '/admin/no-such-route'],
      ['GET', '/api/admin/find'],
    ];
    const answers = [];
    for (const [method, path] of routes) answers.push(await call(deps, method, path, { token, body: {} }));
    expect(answers.map((a) => a.status)).toEqual(routes.map(() => 403));
    expect(new Set(answers.map((a) => a.body.error)).size).toBe(1);
  });

  it('refuses /admin with 401 when nobody is signed in', async () => {
    expect((await call(await ready(), 'GET', '/admin/find')).status).toBe(401);
  });

  it('refuses a department session that reaches for another department', async () => {
    const deps = await ready();
    const token = await staffToken(deps);
    const deposit = await call(deps, 'POST', '/deposits', {
      token,
      body: depositInput({ department: 'Student Life', series: '330-02' }),
    });
    expect(deposit.status).toBe(403);
    const summary = await call(deps, 'GET', '/deposits/summary', { token, query: { department: 'Student Life' } });
    expect(summary.status).toBe(403);
    expect(deps.store.calls).toEqual([]);
  });

  it('refuses work on another session deposit the same way as on one that does not exist', async () => {
    const deps = await ready();
    const opened = await call(deps, 'POST', '/deposits', { token: await staffToken(deps), body: depositInput() });
    const other = await staffToken(deps, 'Student Life');
    const theirs = await call(deps, 'POST', `/deposits/${opened.body.depositId}/complete`, { token: other });
    const missing = await call(deps, 'POST', '/deposits/20200101T000000Z-zzzz/complete', { token: other });
    expect(theirs.status).toBe(403);
    expect(missing).toEqual(theirs);
  });
});

describe('input checks', () => {
  it('answers 400 naming the field for a malformed body', async () => {
    const deps = await ready();
    const token = await staffToken(deps);
    const { title: _title, ...noTitle } = depositInput();
    const missing = await call(deps, 'POST', '/deposits', { token, body: noTitle });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toContain('title');

    const badSize = await call(deps, 'POST', '/deposits', {
      token,
      body: depositInput({ files: [{ name: 'a.pdf', size: -1 }] }),
    });
    expect(badSize.status).toBe(400);
    expect(badSize.body.error).toContain('files.0.size');

    const notJson = await call(deps, 'POST', '/deposits', { token, rawBody: '{not json' });
    expect(notJson.status).toBe(400);
    const nothing = await call(deps, 'POST', '/deposits', { token });
    expect(nothing.status).toBe(400);

    const session = await call(deps, 'POST', '/session', { body: { department: 'Business Office', passcode: PASSCODE } });
    expect(session.status).toBe(400);
    expect(session.body.error).toMatch(/name|email/);
    expect(deps.store.calls).toEqual([]);
  });

  it('answers 500 in plain words when something unexpected breaks', async () => {
    const deps = await ready();
    const token = await staffToken(deps);
    deps.schedules = async () => {
      throw new Error('secret internal detail');
    };
    const logged: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => logged.push(args);
    try {
      const result = await call(deps, 'GET', '/schedules', { token });
      expect(result.status).toBe(500);
      expect(result.body.error).not.toContain('secret internal detail');
    } finally {
      console.error = original;
    }
    expect(logged).toHaveLength(1);
  });
});

describe('a deposit over HTTP', () => {
  it('goes from open to complete', async () => {
    const deps = await ready();
    const token = await staffToken(deps);
    const opened = await call(deps, 'POST', '/deposits', { token, body: depositInput() });
    expect(opened.status).toBe(200);
    expect(opened.body.stem).toBe('220.01.2025');
    expect(opened.body.files.map((f: { recordNumber: string }) => f.recordNumber)).toEqual(['220.01.2025.202612111', '220.01.2025.202612112']);

    for (const file of opened.body.files as { fileId: string }[]) {
      const base = `/deposits/${opened.body.depositId}/files/${file.fileId}`;
      const urls = await call(deps, 'POST', `${base}/parts`, { token, body: { parts: [1], checksums: { 1: 'sum' } } });
      expect(urls.status).toBe(200);
      const uploadId = new URL(urls.body.urls[1]).searchParams.get('upload')!;
      const etag = deps.store.receivePart(uploadId, 1, 10, 'sum');
      const done = await call(deps, 'POST', `${base}/complete`, {
        token,
        body: { parts: [{ n: 1, etag, checksum: 'sum' }], sha256: 'b'.repeat(64) },
      });
      expect(done.status).toBe(200);
    }

    const complete = await call(deps, 'POST', `/deposits/${opened.body.depositId}/complete`, { token });
    expect(complete.status).toBe(200);
    expect(complete.body).toEqual({
      stem: '220.01.2025',
      files: [
        { name: 'invoices.pdf', recordNumber: '220.01.2025.202612111' },
        { name: 'payments.xlsx', recordNumber: '220.01.2025.202612112' },
      ],
      noticeSent: true,
    });

    const summary = await call(deps, 'GET', '/deposits/summary', { token, query: { department: 'Business Office' } });
    expect(summary.body).toEqual({ '220-01': { 2025: 1 } });
  });
});

describe('college sign-in mode', () => {
  const college = () => newDeps({ signInMode: 'college', signIn: { domain: 'signin.example.edu', clientId: 'client' } });

  it('takes the session from the account', async () => {
    const deps = college();
    const claims = { email: 'sam@example.edu', name: 'Sam Sample', email_verified: true };
    const session = await call(deps, 'GET', '/session', { claims });
    expect(session.body).toEqual({ role: 'staff', name: 'Sam Sample', email: 'sam@example.edu', verified: true });
    const schedules = await call(deps, 'GET', '/schedules', { claims });
    expect(schedules.body.departments).toHaveLength(3);
    expect((await call(deps, 'GET', '/admin/find', { claims })).status).toBe(403);
    expect((await call(deps, 'GET', '/config')).body.signIn).toEqual({ domain: 'signin.example.edu', clientId: 'client' });
  });

  it('answers 401 with no account and 403 for an account that is not allowed', async () => {
    const deps = college();
    expect((await call(deps, 'GET', '/schedules')).status).toBe(401);
    expect((await call(deps, 'GET', '/schedules', { claims: { email: 'sam@elsewhere.example' } })).status).toBe(403);
  });

  it('does not take passcodes or passcode tokens', async () => {
    const passcodeDeps = await ready();
    const token = await staffToken(passcodeDeps);
    const deps = college();
    expect((await call(deps, 'GET', '/schedules', { token })).status).toBe(401);
    const signIn = await call(deps, 'POST', '/session', {
      body: { department: 'Business Office', passcode: PASSCODE, name: 'Sam', email: 'sam@example.edu' },
    });
    expect(signIn.status).toBe(404);
  });
});
