import { describe, expect, it } from 'vitest';
import { managerSignInFinish, managerSignInStart, sessionFromToken, setPasscode } from '../../src/api/auth';
import { signedSesRequest } from '../../src/api/aws';
import { handler } from '../../src/api/http';
import { addAddress, isManager, listManagers, noticeAddresses, removeAddress, sendLinkAgain } from '../../src/api/managers';
import type { MemoryDeps } from '../../src/api/memory';
import { ApiError, type Session } from '../../src/api/ports';
import { makeDeposit, manager, newDeps, staff } from './helpers';

const PASSCODE = 'a long records passcode';
const second: Session = { role: 'manager', name: 'Second Manager', email: 'second@example.edu', verified: true };

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error('Expected the call to be refused.');
}

const audits = async (deps: MemoryDeps) => (await deps.index.query('audit', 'audit#')).map((a) => ({ action: a.action, by: a.by, detail: a.detail }));

async function signIn(deps: MemoryDeps, email: string): Promise<string> {
  await managerSignInStart(deps, PASSCODE, email);
  const code = /\b(\d{6})\b/.exec(deps.mailer.sent.at(-1)!.text)![1]!;
  return managerSignInFinish(deps, email, code);
}

function call(deps: MemoryDeps, method: string, path: string, token: string, body?: unknown) {
  return handler({ method, path, headers: { authorization: `Bearer ${token}` }, query: {}, body: body === undefined ? null : JSON.stringify(body) }, deps);
}

describe('the stored list of records managers', () => {
  it('starts from the install setting while the list is empty, then ignores it', async () => {
    const deps = newDeps({ managerEmails: [' Records@Example.edu ', 'records@example.edu'] });
    expect(await isManager(deps, 'records@example.edu')).toBe(true);
    const view = await listManagers(deps, manager);
    expect(view.managers).toEqual([{ email: 'records@example.edu', from: 'install', addedBy: 'install settings', addedAt: expect.any(String), you: true }]);

    // The install setting changes later (a new deploy with another address): the stored list stands.
    await addAddress(deps, manager, 'manager', 'second@example.edu');
    const later = { ...deps, config: { ...deps.config, managerEmails: ['someone@example.edu'] } };
    expect(await isManager(later, 'someone@example.edu')).toBe(false);
    expect(await isManager(later, 'records@example.edu')).toBe(true);
    // Removing the seeded manager works like any other, and a new deploy does not bring them back.
    await removeAddress(later, second, 'manager', 'records@example.edu');
    const again = { ...deps, config: { ...deps.config, managerEmails: ['records@example.edu'] } };
    expect(await isManager(again, 'records@example.edu')).toBe(false);
  });

  it('adds and removes managers, lower case, with a log entry for each', async () => {
    const deps = newDeps();
    await addAddress(deps, manager, 'manager', ' Second@Example.EDU ');
    expect(await isManager(deps, 'second@example.edu')).toBe(true);
    expect((await refusal(addAddress(deps, manager, 'manager', 'second@example.edu'))).status).toBe(409);
    expect((await refusal(addAddress(deps, manager, 'manager', 'not an address'))).status).toBe(400);
    await removeAddress(deps, manager, 'manager', 'second@example.edu');
    expect(await isManager(deps, 'second@example.edu')).toBe(false);
    expect((await refusal(removeAddress(deps, manager, 'manager', 'second@example.edu'))).status).toBe(404);
    expect(await audits(deps)).toEqual([
      { action: 'manager.added', by: 'records@example.edu', detail: { email: 'second@example.edu' } },
      { action: 'manager.removed', by: 'records@example.edu', detail: { email: 'second@example.edu', from: 'page' } },
    ]);
    // Each change also has its copy under _admin/, so the index can be rebuilt from the bucket.
    expect(deps.store.calls.filter((c) => c.op === 'putText' && c.key.startsWith('_admin/audit/'))).toHaveLength(2);
    // Nothing is taken out of the index: the removed address keeps its item, marked removed.
    expect(await deps.index.get('managers', 'manager#second@example.edu')).toMatchObject({ removedBy: 'records@example.edu' });
  });

  it('never lets a manager remove themselves, or the last manager', async () => {
    const deps = newDeps();
    const self = await refusal(removeAddress(deps, manager, 'manager', 'Records@example.edu'));
    expect(self.status).toBe(400);
    expect(self.message).toBe('You cannot remove yourself. Ask another records manager to do it.');
    await addAddress(deps, manager, 'manager', 'second@example.edu');
    await removeAddress(deps, second, 'manager', 'records@example.edu');
    // Now second is the only one: nobody can remove them, not even someone with an old token.
    const last = await refusal(removeAddress(deps, manager, 'manager', 'second@example.edu'));
    expect(last.status).toBe(409);
    expect(last.message).toContain('last records manager');
  });

  it('holds added managers to the college email domain when it is set', async () => {
    const deps = newDeps();
    for (const address of ['someone@elsewhere.example', 'someone@sub.example.edu', 'someone@example.edu.evil.example']) {
      expect((await refusal(addAddress(deps, manager, 'manager', address))).message).toBe('A records manager must use an email address at example.edu.');
    }
    // Two "@" is not an email address at all.
    expect((await refusal(addAddress(deps, manager, 'manager', 'a@evil.example@example.edu'))).status).toBe(400);
    expect(await isManager(deps, 'a@evil.example@example.edu')).toBe(false);
    // Notice addresses have no rights, so they may be anywhere.
    await addAddress(deps, manager, 'notice', 'Auditor@Elsewhere.example');
    const open = newDeps({ allowedEmailDomain: '' });
    await addAddress(open, manager, 'manager', 'someone@elsewhere.example');
    expect(await isManager(open, 'someone@elsewhere.example')).toBe(true);
  });

  it('is for records managers only', async () => {
    const deps = newDeps();
    expect((await refusal(listManagers(deps, staff))).status).toBe(403);
    expect((await refusal(addAddress(deps, staff, 'manager', 'sam@example.edu'))).status).toBe(403);
    expect((await refusal(removeAddress(deps, staff, 'notice', 'sam@example.edu'))).status).toBe(403);
    expect((await refusal(sendLinkAgain(deps, staff, 'sam@example.edu'))).status).toBe(403);
  });
});

describe('signing in as a records manager', () => {
  it('lets an added manager sign in the usual way, and refuses a removed one at their next request', async () => {
    const deps = newDeps();
    await setPasscode(deps, manager, 'manager', PASSCODE);
    expect((await refusal(managerSignInStart(deps, PASSCODE, 'second@example.edu'))).status).toBe(401);
    await addAddress(deps, manager, 'manager', 'second@example.edu');
    const token = await signIn(deps, 'second@example.edu');
    expect(sessionFromToken(deps, token)!.role).toBe('manager');
    expect((await call(deps, 'GET', '/api/admin/managers', token)).status).toBe(200);

    await removeAddress(deps, manager, 'manager', 'second@example.edu');
    // The token has hours left, but the list is read on every manager request.
    expect((await call(deps, 'GET', '/api/admin/managers', token)).status).toBe(401);
    expect((await call(deps, 'GET', '/api/admin/deposits', token)).status).toBe(401);
    expect((await refusal(managerSignInStart(deps, PASSCODE, 'second@example.edu'))).status).toBe(401);
  });

  it('never lets a notice-only address sign in as a manager', async () => {
    const deps = newDeps();
    await setPasscode(deps, manager, 'manager', PASSCODE);
    await addAddress(deps, manager, 'notice', 'auditor@example.edu');
    expect((await refusal(managerSignInStart(deps, PASSCODE, 'auditor@example.edu'))).status).toBe(401);
    expect(await isManager(deps, 'auditor@example.edu')).toBe(false);
  });

  it('takes the manager role in college sign-in from the stored list', async () => {
    const deps = newDeps({ signInMode: 'college' });
    const claims = (email: string) => ({ method: 'GET', path: '/api/admin/managers', headers: {}, query: {}, body: null, claims: { email } });
    expect((await handler(claims('second@example.edu'), deps)).status).toBe(403);
    await addAddress(deps, manager, 'manager', 'second@example.edu');
    expect((await handler(claims('second@example.edu'), deps)).status).toBe(200);
    // An added manager is let in even when a deposit list keeps out everyone else.
    const listed = newDeps({ signInMode: 'college', depositorEmails: ['sam@example.edu'] });
    await addAddress(listed, manager, 'manager', 'second@example.edu');
    expect((await handler(claims('second@example.edu'), listed)).status).toBe(200);
  });

  it('works through the page routes, with the address in the path', async () => {
    const deps = newDeps();
    await setPasscode(deps, manager, 'manager', PASSCODE);
    const token = await signIn(deps, 'records@example.edu');
    expect((await call(deps, 'POST', '/api/admin/managers', token, { email: 'second@example.edu' })).status).toBe(200);
    expect((await call(deps, 'POST', '/api/admin/notices', token, { email: 'auditor@example.edu' })).status).toBe(200);
    expect((await call(deps, 'DELETE', `/api/admin/notices/${encodeURIComponent('auditor@example.edu')}`, token)).status).toBe(200);
    expect((await call(deps, 'DELETE', `/api/admin/managers/${encodeURIComponent('records@example.edu')}`, token)).status).toBe(400);
    const view = JSON.parse((await call(deps, 'GET', '/api/admin/managers', token)).body);
    expect(view.managers.map((m: { email: string }) => m.email).sort()).toEqual(['records@example.edu', 'second@example.edu']);
    expect(view.notices).toEqual([]);
  });
});

describe('recovery by the AWS administrator', () => {
  it('replaces the list once with the addresses in the recovery setting, with a log entry', async () => {
    const deps = newDeps();
    await addAddress(deps, manager, 'manager', 'second@example.edu');
    // Every manager has left: the administrator sets the recovery setting and deploys.
    const recovering = { ...deps, config: { ...deps.config, managerRecovery: ['New.Manager@example.edu'] } };
    expect(await isManager(recovering, 'new.manager@example.edu')).toBe(true);
    expect(await isManager(recovering, 'records@example.edu')).toBe(false);
    expect(await isManager(recovering, 'second@example.edu')).toBe(false);
    expect((await audits(deps)).at(-1)).toEqual({
      action: 'managers.recovered',
      by: 'install settings',
      detail: { addresses: ['new.manager@example.edu'], removed: ['records@example.edu', 'second@example.edu'] },
    });

    // Left set by mistake, it does not undo what managers do afterwards (it applies once per list).
    const newcomer: Session = { ...manager, email: 'new.manager@example.edu' };
    await addAddress(recovering, newcomer, 'manager', 'third@example.edu');
    const restarted = { ...deps, config: { ...deps.config, managerRecovery: ['new.manager@example.edu'] } };
    expect(await isManager(restarted, 'third@example.edu')).toBe(true);
    expect((await audits(deps)).filter((a) => a.action === 'managers.recovered')).toHaveLength(1);
  });

  it('cannot be set off from the page: no route takes it', async () => {
    const deps = newDeps();
    await setPasscode(deps, manager, 'manager', PASSCODE);
    const token = await signIn(deps, 'records@example.edu');
    for (const path of ['/api/admin/managers/recover', '/api/admin/recovery']) {
      expect((await call(deps, 'POST', path, token, { email: 'x@example.edu' })).status).toBe(404);
    }
  });
});

describe('deposit notices', () => {
  it('go to the sender, the liaison, every manager and every notice address, each once', async () => {
    const deps = newDeps();
    await addAddress(deps, manager, 'manager', 'second@example.edu');
    await addAddress(deps, manager, 'notice', 'Auditor@Elsewhere.example');
    await addAddress(deps, manager, 'notice', 'SAM@example.edu');
    expect((await noticeAddresses(deps)).sort()).toEqual(['auditor@elsewhere.example', 'records@example.edu', 'sam@example.edu', 'second@example.edu']);
    deps.mailer.sent.length = 0;
    await makeDeposit(deps);
    expect(deps.mailer.sent).toHaveLength(1);
    const to = deps.mailer.sent[0]!.to.map((a) => a.toLowerCase());
    expect(to.sort()).toEqual([...new Set(to)].sort());
    expect(to).toEqual(expect.arrayContaining(['sam@example.edu', 'records@example.edu', 'second@example.edu', 'auditor@elsewhere.example']));
  });

  it('stop going to a removed address', async () => {
    const deps = newDeps();
    await addAddress(deps, manager, 'notice', 'auditor@example.edu');
    await removeAddress(deps, manager, 'notice', 'auditor@example.edu');
    await makeDeposit(deps);
    expect(deps.mailer.sent[0]!.to).not.toContain('auditor@example.edu');
  });

  it('still reach everyone else when one address is refused, and the deposit still completes', async () => {
    const deps = newDeps();
    await addAddress(deps, manager, 'notice', 'unconfirmed@example.edu');
    deps.mailer.refuses.add('unconfirmed@example.edu');
    const opened = await makeDeposit(deps);
    const reached = deps.mailer.sent.flatMap((m) => m.to);
    expect(reached).not.toContain('unconfirmed@example.edu');
    expect(reached).toEqual(expect.arrayContaining(['sam@example.edu', 'records@example.edu']));
    expect(deps.mailer.sent.every((m) => m.to.length === 1)).toBe(true);
    const deposit = (await deps.index.scan('deposit')).find((d) => d.pk === `deposit#${opened.depositId}`)!;
    expect(deposit).toMatchObject({ status: 'complete', mailedAt: expect.any(String) });
  });
});

describe('the email sandbox', () => {
  it('says nothing about email once SES can send to anyone', async () => {
    const deps = newDeps();
    await addAddress(deps, manager, 'notice', 'auditor@example.edu');
    const view = await listManagers(deps, manager);
    expect(view.sandbox).toBe(false);
    expect(view.notices[0]).not.toHaveProperty('mail');
    expect(deps.mailCheck.asked).toEqual([]);
  });

  it('asks SES to email the link to a new address, and shows who has confirmed', async () => {
    const deps = newDeps();
    deps.mailCheck.sandbox = true;
    deps.mailCheck.confirmed.add('records@example.edu');
    await addAddress(deps, manager, 'manager', 'Second@example.edu');
    await addAddress(deps, manager, 'notice', 'auditor@example.edu');
    expect(deps.mailCheck.asked).toEqual([
      { address: 'second@example.edu', again: false },
      { address: 'auditor@example.edu', again: false },
    ]);
    deps.mailCheck.unreadable.add('auditor@example.edu');
    const view = await listManagers(deps, manager);
    expect(view.sandbox).toBe(true);
    expect(Object.fromEntries([...view.managers, ...view.notices].map((a) => [a.email, a.mail]))).toEqual({
      'records@example.edu': 'can-receive',
      'second@example.edu': 'waiting',
      'auditor@example.edu': 'unknown',
    });
    await sendLinkAgain(deps, manager, 'second@example.edu');
    expect(deps.mailCheck.asked.at(-1)).toEqual({ address: 'second@example.edu', again: true });
    expect((await refusal(sendLinkAgain(deps, manager, 'stranger@example.edu'))).status).toBe(404);
  });

  it('counts an address as confirmed when its whole domain is, and asks for no link', async () => {
    const deps = newDeps();
    deps.mailCheck.sandbox = true;
    deps.mailCheck.confirmed.add('example.edu');
    await addAddress(deps, manager, 'manager', 'second@example.edu');
    expect(deps.mailCheck.asked).toEqual([]);
    expect((await listManagers(deps, manager)).managers.every((m) => m.mail === 'can-receive')).toBe(true);
  });

  it('says it could not check when SES cannot be asked, and still adds the address', async () => {
    const deps = newDeps();
    deps.mailCheck.sandbox = null;
    await addAddress(deps, manager, 'notice', 'auditor@example.edu');
    const view = await listManagers(deps, manager);
    expect(view.sandbox).toBeNull();
    expect(view.notices[0]!.mail).toBe('unknown');
  });

  it('signs the call that sends the link again with Signature Version 4, for SES in its own region', () => {
    const request = signedSesRequest(
      { Action: 'VerifyEmailIdentity', EmailAddress: 'second@example.edu' },
      'us-east-1',
      { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', sessionToken: 'made-up-token' },
      new Date('2026-12-11T15:04:05.123Z'),
    );
    expect(request.url).toBe('https://email.us-east-1.amazonaws.com/');
    expect(request.body).toBe('Action=VerifyEmailIdentity&EmailAddress=second%40example.edu&Version=2010-12-01');
    expect(request.headers['x-amz-date']).toBe('20261211T150405Z');
    expect(request.headers['x-amz-security-token']).toBe('made-up-token');
    expect(request.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261211\/us-east-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );
  });
});
