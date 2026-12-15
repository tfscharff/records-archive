// "Get all of these back": everything a Find deposits search lists, asked for in one request.

import { describe, expect, it } from 'vitest';
import { placeHold, voidDeposit } from '../../src/api/admin';
import { openDeposit } from '../../src/api/deposits';
import { handler } from '../../src/api/http';
import type { MemoryDeps } from '../../src/api/memory';
import { ApiError } from '../../src/api/ports';
import {
  groupName,
  listRetrievals,
  onRestoreCompleted,
  parseJobKey,
  planBulkRetrieval,
  requestBulkRetrieval,
  requestRetrieval,
  retrievalDownloads,
  runRetrievalJob,
  type GroupView,
} from '../../src/api/retrievals';
import { putOldSchemeDeposit } from '../../src/dev/server';
import { depositInput, makeDeposit, manager, newDeps, staff } from './helpers';

const DAY = 24 * 60 * 60 * 1000;
const plenty = () => 10 * 60 * 1000;
const restores = (deps: MemoryDeps) => deps.store.calls.filter((c) => c.op === 'requestRestore').map((c) => c.key);
const jobFiles = (deps: MemoryDeps) => [...deps.store.objects.keys()].filter((k) => k.startsWith('_admin/retrieval-jobs/'));
const keysOf = (deps: MemoryDeps, depositId: string) =>
  [...deps.index.items.values()].filter((i) => i.pk === `deposit#${depositId}` && i.kind === 'file').map((i) => String(i.key));

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error('Expected the call to be refused.');
}

/** Three complete deposits of 220.01 (two in FY2025), a void one and an unfinished one. */
async function series(deps: MemoryDeps) {
  const a = await makeDeposit(deps, staff, { year: 2024 });
  const b = await makeDeposit(deps, staff, { year: 2025 });
  const c = await makeDeposit(deps, staff, { year: 2025, files: [{ name: 'ledger.pdf', size: 5000 }] });
  const mistake = await makeDeposit(deps, staff, { year: 2023 });
  await voidDeposit(deps, manager, mistake.depositId, 'Sent to the wrong series');
  const unfinished = await openDeposit(deps, staff, depositInput({ year: 2022 }));
  deps.mailer.sent.length = 0;
  return { a, b, c, mistake, unfinished };
}

const expectOf = (plan: { deposits: number; files: number; bytes: number }) => ({ deposits: plan.deposits, files: plan.files, bytes: plan.bytes });

describe('planBulkRetrieval', () => {
  it('lists what a search would ask for and counts what it leaves out, asking the archive nothing', async () => {
    const deps = newDeps();
    const { a } = await series(deps);
    // One file already on its way back is not asked for again.
    await requestRetrieval(deps, manager, { recordNumber: a.files[0]!.recordNumber }, 'Bulk');
    const before = restores(deps).length;

    const plan = await planBulkRetrieval(deps, manager, { number: ' 220.01 ' });
    expect(plan).toMatchObject({
      name: 'Series 220.01',
      deposits: 3,
      files: 4, // a: 1 of 2 (one already asked), b: 2, c: 1
      bytes: 2000 + 3000 + 5000,
      leftOut: {
        void: { deposits: 1, files: 2 },
        incomplete: { deposits: 1, files: 2 },
        alreadyAsked: { files: 1, bytes: 1000 },
      },
      onHold: 0,
      limits: { files: 2000, bytes: 200 * 1024 ** 3 },
      tooBig: null,
    });
    expect(restores(deps).length).toBe(before);
    expect(jobFiles(deps)).toEqual([]);

    const year = await planBulkRetrieval(deps, manager, { number: '220.01.2025' });
    expect(year).toMatchObject({ name: 'Series 220.01, FY2025', deposits: 2, files: 3 });
    expect((await planBulkRetrieval(deps, manager, { department: 'Business Office', fy: 2025 })).deposits).toBe(2);
  });

  it('says in words when a search is over the limit, and asks for nothing', async () => {
    const deps = newDeps({ maxRetrievalFiles: 3 });
    await series(deps);
    const plan = await planBulkRetrieval(deps, manager, { number: '220.01' });
    expect(plan.files).toBe(5);
    expect(plan.tooBig).toMatch(/finds 5 files.*at most 3 files.*Narrow the search/);
    const refused = await refusal(requestBulkRetrieval(deps, manager, { number: '220.01' }, 'Bulk', expectOf(plan)));
    expect(refused.status).toBe(400);
    expect(refused.message).toBe(plan.tooBig);
    expect(await deps.index.scan('retrieval-group')).toEqual([]);
    expect(await deps.index.scan('retrieval')).toEqual([]);

    const bytes = newDeps({ maxRetrievalBytes: 6000 });
    await series(bytes);
    expect((await planBulkRetrieval(bytes, manager, { number: '220.01' })).tooBig).toMatch(/at most 2000 files and 5\.9 KB/);
  });

  it('includes deposits on hold: a hold stops destruction, not getting records back', async () => {
    const deps = newDeps();
    await series(deps);
    await placeHold(deps, manager, { stem: '220.01.2025' }, 'Example audit');
    const plan = await planBulkRetrieval(deps, manager, { number: '220.01' });
    expect(plan).toMatchObject({ deposits: 3, onHold: 2 });
  });

  it('finds a deposit made before record numbers by the start of its series', async () => {
    const deps = newDeps();
    const old = await putOldSchemeDeposit(deps);
    const plan = await planBulkRetrieval(deps, manager, { number: '100.06' });
    expect(plan).toMatchObject({ deposits: 1, files: 2, bytes: 508_000 });
    const { groupId } = await requestBulkRetrieval(deps, manager, { number: '100.06' }, 'Bulk', expectOf(plan));
    await runRetrievalJob(deps, groupId, 1, plenty);
    expect(restores(deps).sort()).toEqual([...old.keys].sort());
    const [group] = (await listRetrievals(deps)) as GroupView[];
    expect(group!.members[0]!.label).toBe('rec-100-06-fy2018');
  });

  it('is for the records manager only', async () => {
    const deps = newDeps();
    expect((await refusal(planBulkRetrieval(deps, staff, {}))).status).toBe(403);
    expect((await refusal(requestBulkRetrieval(deps, staff, {}, 'Bulk', { deposits: 0, files: 0, bytes: 0 }))).status).toBe(403);
  });
});

describe('requestBulkRetrieval', () => {
  it('records one retrieval per deposit under one group, audits each, and hands the asking to the background function', async () => {
    const deps = newDeps();
    const { a, b, c } = await series(deps);
    const plan = await planBulkRetrieval(deps, manager, { number: '220.01' });
    const result = await requestBulkRetrieval(deps, manager, { number: '220.01' }, 'Standard', expectOf(plan));
    expect(result).toMatchObject({ deposits: 3, files: 5, bytes: 11000 });

    // Nothing is asked of the archive in the web request itself.
    expect(restores(deps)).toEqual([]);
    expect(jobFiles(deps)).toEqual([`_admin/retrieval-jobs/${result.groupId}/1.json`]);
    expect(parseJobKey(jobFiles(deps)[0]!)).toEqual({ groupId: result.groupId, round: 1 });

    const retrievals = await deps.index.scan('retrieval');
    expect(retrievals.map((r) => r.depositId).sort()).toEqual([a.depositId, b.depositId, c.depositId].sort());
    expect(retrievals.every((r) => r.groupId === result.groupId && r.tier === 'Standard')).toBe(true);

    const audits = (await deps.index.scan('audit')).filter((i) => i.pk === 'audit');
    expect(audits.filter((x) => x.action === 'retrieval.requested')).toHaveLength(3);
    expect(audits.filter((x) => x.action === 'retrieval.requested').every((x) => (x.detail as { groupId: string }).groupId === result.groupId)).toBe(true);
    expect(audits.filter((x) => x.action === 'retrieval.group.requested')).toHaveLength(1);

    // The background function asks for each file once, and a second run asks for nothing.
    expect(await runRetrievalJob(deps, result.groupId, 1, plenty)).toEqual({ asked: 5, left: 0 });
    const all = [a, b, c].flatMap((d) => keysOf(deps, d.depositId));
    expect(restores(deps).sort()).toEqual(all.sort());
    expect(deps.store.calls.filter((x) => x.op === 'requestRestore').every((x) => x.tier === 'Standard' && x.days === 7)).toBe(true);
    expect(await runRetrievalJob(deps, result.groupId, 1, plenty)).toEqual({ asked: 0, left: 0 });
    expect(restores(deps)).toHaveLength(5);
    expect(jobFiles(deps)).toHaveLength(1);
  });

  it('never asks again for a file already asked for, even through a second group', async () => {
    const deps = newDeps();
    const { a } = await series(deps);
    await requestRetrieval(deps, manager, { recordNumber: a.files[0]!.recordNumber }, 'Bulk');
    const first = await planBulkRetrieval(deps, manager, { number: '220.01' });
    const one = await requestBulkRetrieval(deps, manager, { number: '220.01' }, 'Bulk', expectOf(first));
    await runRetrievalJob(deps, one.groupId, 1, plenty);
    const counts = new Map<string, number>();
    for (const key of restores(deps)) counts.set(key, (counts.get(key) ?? 0) + 1);
    expect([...counts.values()].every((n) => n === 1)).toBe(true);
    expect(counts.size).toBe(5);

    // Everything is now on its way back: a second request finds nothing to ask for.
    const again = await planBulkRetrieval(deps, manager, { number: '220.01' });
    expect(again).toMatchObject({ deposits: 0, files: 0, leftOut: { alreadyAsked: { files: 5 } } });
    expect((await refusal(requestBulkRetrieval(deps, manager, { number: '220.01' }, 'Bulk', expectOf(again)))).status).toBe(409);

    // Once the copies have been put away again (7 days after they came back), they can be asked for again.
    for (const key of counts.keys()) {
      deps.store.finishRestore(key);
      await onRestoreCompleted(deps, key);
    }
    expect((await planBulkRetrieval(deps, manager, { number: '220.01' })).files).toBe(0);
    deps.clock.advance(7 * DAY + 1000);
    expect((await planBulkRetrieval(deps, manager, { number: '220.01' })).files).toBe(5);
  });

  it('asks for nothing when the search has changed since the records manager looked', async () => {
    const deps = newDeps();
    await series(deps);
    const plan = await planBulkRetrieval(deps, manager, { number: '220.01' });
    await makeDeposit(deps, staff, { year: 2025 });
    const changed = await refusal(requestBulkRetrieval(deps, manager, { number: '220.01' }, 'Bulk', expectOf(plan)));
    expect(changed.status).toBe(409);
    expect(changed.message).toMatch(/changed since you looked: it is now 4 deposits and 7 files\. Nothing was asked for/);
    expect(await deps.index.scan('retrieval')).toEqual([]);
  });

  it('hands the rest on to a new round when time runs short, and when the archive refuses a file', async () => {
    const deps = newDeps();
    await series(deps);
    const plan = await planBulkRetrieval(deps, manager, { number: '220.01' });
    const { groupId } = await requestBulkRetrieval(deps, manager, { number: '220.01' }, 'Bulk', expectOf(plan));

    expect(await runRetrievalJob(deps, groupId, 1, () => 5_000)).toEqual({ asked: 0, left: 5 });
    expect(jobFiles(deps)).toContain(`_admin/retrieval-jobs/${groupId}/2.json`);

    const real = deps.store.requestRestore.bind(deps.store);
    let refuseOnce = true;
    deps.store.requestRestore = async (key, tier, days) => {
      if (refuseOnce) {
        refuseOnce = false;
        throw new Error('SlowDown');
      }
      return real(key, tier, days);
    };
    expect(await runRetrievalJob(deps, groupId, 2, plenty)).toEqual({ asked: 4, left: 1 });
    expect(jobFiles(deps)).toContain(`_admin/retrieval-jobs/${groupId}/3.json`);
    expect(await runRetrievalJob(deps, groupId, 3, plenty)).toEqual({ asked: 1, left: 0 });
    expect(jobFiles(deps)).not.toContain(`_admin/retrieval-jobs/${groupId}/4.json`);
  });
});

describe('a group in the Get records back list', () => {
  it('shows as one thing asked for, with its progress, one email when all is back, and downloads per file', async () => {
    const deps = newDeps();
    const { a, b, c } = await series(deps);
    await requestRetrieval(deps, manager, { recordNumber: c.files[0]!.recordNumber }, 'Bulk'); // a single one, listed beside it
    deps.clock.advance(1000);
    const plan = await planBulkRetrieval(deps, manager, { number: '220.01.2025' });
    expect(plan).toMatchObject({ deposits: 1, files: 2 }); // c's one file is already asked for
    const both = await planBulkRetrieval(deps, manager, { department: 'Business Office' });
    const { groupId } = await requestBulkRetrieval(deps, manager, { department: 'Business Office' }, 'Bulk', expectOf(both));

    let list = await listRetrievals(deps);
    expect(list.map((e) => e.type)).toEqual(['group', 'one']);
    let group = list[0] as GroupView;
    expect(group).toMatchObject({ groupId, name: 'Business Office', deposits: 2, files: 4, filesAsked: 0, filesReady: 0, status: 'pending' });
    expect(group.members).toHaveLength(2);
    expect(group.leftOut).toMatchObject({ void: { deposits: 1 }, incomplete: { deposits: 1 }, alreadyAsked: { files: 1 } });

    await runRetrievalJob(deps, groupId, 1, plenty);
    const keys = [a, b].flatMap((d) => keysOf(deps, d.depositId));
    group = (await listRetrievals(deps))[0] as GroupView;
    expect(group).toMatchObject({ filesAsked: 4, filesReady: 0 });

    // Deposit a comes back first: its own links work, the group is still waiting, no email yet.
    for (const key of keysOf(deps, a.depositId)) {
      deps.store.finishRestore(key);
      await onRestoreCompleted(deps, key);
    }
    list = await listRetrievals(deps);
    group = list[0] as GroupView;
    expect(group).toMatchObject({ filesReady: 2, status: 'pending', availableUntil: null });
    const first = group.members.find((m) => m.depositId === a.depositId)!;
    expect(first.status).toBe('ready');
    expect(await retrievalDownloads(deps, manager, first.retrievalId)).toHaveLength(2);
    expect(deps.mailer.sent).toEqual([]);

    deps.clock.advance(DAY);
    for (const key of keys.slice(2)) {
      deps.store.finishRestore(key);
      await onRestoreCompleted(deps, key);
      await onRestoreCompleted(deps, key); // a report can come twice
    }
    group = (await listRetrievals(deps))[0] as GroupView;
    expect(group).toMatchObject({ filesReady: 4, status: 'ready' });
    // The first deposit back is the first put away again.
    expect(group.availableUntil).toBe(first.availableUntil);
    expect(deps.mailer.sent).toHaveLength(1);
    expect(deps.mailer.sent[0]!.subject).toBe('Ready to download: Business Office');
    expect(deps.mailer.sent[0]!.text).toContain('4 files from 2 deposits');
    expect(deps.mailer.sent[0]!.text).toContain(`admin.html#retrieval=${groupId}`);
    for (const member of group.members) expect((await retrievalDownloads(deps, manager, member.retrievalId)).length).toBe(2);
  });
});

describe('the bulk routes', () => {
  it('show the plan, then ask once the plan is confirmed', async () => {
    const deps = newDeps({ signInMode: 'college' });
    await series(deps);
    const call = async (method: string, path: string, query: Record<string, string> = {}, body?: unknown) => {
      const result = await handler(
        { method, path, headers: {}, query, body: body === undefined ? null : JSON.stringify(body), claims: { email: 'records@example.edu' } },
        deps,
      );
      return { status: result.status, body: JSON.parse(result.body) };
    };
    const plan = await call('GET', '/api/admin/retrievals/plan', { number: '220.01', department: '', fy: '' });
    expect(plan.status).toBe(200);
    expect(plan.body).toMatchObject({ deposits: 3, files: 5 });
    expect((await call('POST', '/api/admin/retrievals', {}, { search: { number: '220.01' }, tier: 'Bulk' })).status).toBe(400);
    const asked = await call('POST', '/api/admin/retrievals', {}, { search: { number: '220.01' }, expect: expectOf(plan.body), tier: 'Bulk' });
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({ deposits: 3, files: 5 });
    const list = await call('GET', '/api/admin/retrievals');
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ type: 'group', groupId: asked.body.groupId });
  });
});

describe('groupName', () => {
  it('names a search in plain words', () => {
    expect(groupName({ number: '220.01' })).toBe('Series 220.01');
    expect(groupName({ number: '220.01.2025' })).toBe('Series 220.01, FY2025');
    expect(groupName({ number: 'rec-100-06-fy2018' })).toBe('Code rec-100-06-fy2018');
    expect(groupName({ department: 'Business Office', series: '220-01', fy: 2025 })).toBe('Business Office, Series 220-01, FY2025');
    expect(groupName({})).toBe('Every deposit');
  });
});
