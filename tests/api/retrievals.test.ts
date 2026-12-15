import { describe, expect, it } from 'vitest';
import { openDeposit } from '../../src/api/deposits';
import { handler } from '../../src/api/http';
import type { MemoryDeps } from '../../src/api/memory';
import { ApiError } from '../../src/api/ports';
import {
  getRetrieval,
  listRetrievals,
  onRestoreCompleted,
  requestRetrieval,
  retrievalDownloads,
} from '../../src/api/retrievals';
import { putOldSchemeDeposit } from '../../src/dev/server';
import { depositInput, makeDeposit, manager, newDeps, staff } from './helpers';

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error('Expected the call to be refused.');
}

const DAY = 24 * 60 * 60 * 1000;
const restores = (deps: MemoryDeps) => deps.store.calls.filter((c) => c.op === 'requestRestore');

/** Where a file of a deposit is stored: in a folder named by its own record number. */
function keyOf(deposit: { stem: string; depositId: string; files: { name: string; recordNumber: string }[] }, name: string): string {
  const file = deposit.files.find((f) => f.name === name)!;
  return `${deposit.stem}/${deposit.depositId}/${file.recordNumber}/${name}`;
}

/** Stands in for the store finishing a restore and reporting it. */
async function restored(deps: MemoryDeps, key: string) {
  deps.store.finishRestore(key);
  await onRestoreCompleted(deps, key);
}

describe('requestRetrieval', () => {
  it('asks for each file once, kept for 7 days, and says how much is coming', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    const result = await requestRetrieval(deps, manager, { depositId: deposit.depositId }, 'Bulk');
    expect(result.bytes).toBe(3000);
    expect(restores(deps)).toEqual([
      { op: 'requestRestore', key: keyOf(deposit, 'invoices.pdf'), tier: 'Bulk', days: 7 },
      { op: 'requestRestore', key: keyOf(deposit, 'payments.xlsx'), tier: 'Bulk', days: 7 },
    ]);
    expect(await getRetrieval(deps, result.retrievalId)).toMatchObject({
      retrievalId: result.retrievalId,
      depositId: deposit.depositId,
      label: deposit.stem,
      status: 'pending',
      tier: 'Bulk',
      requestedBy: manager.email,
    });
    expect(await listRetrievals(deps)).toHaveLength(1);
    expect(deps.mailer.sent).toHaveLength(1); // the deposit notice only
  });

  it('can ask for a single file, at the standard speed', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    const result = await requestRetrieval(deps, manager, { depositId: deposit.depositId, fileName: 'payments.xlsx' }, 'Standard');
    expect(result.bytes).toBe(2000);
    expect(restores(deps)).toHaveLength(1);
    expect(restores(deps)[0]).toMatchObject({ tier: 'Standard', days: 7 });
    expect((await refusal(requestRetrieval(deps, manager, { depositId: deposit.depositId, fileName: 'nothing.pdf' }, 'Bulk'))).status).toBe(404);
  });

  it('asks for one file by its record number alone, pasted with spaces round it', async () => {
    const deps = newDeps();
    await makeDeposit(deps, staff, { year: 2024 });
    const deposit = await makeDeposit(deps);
    const result = await requestRetrieval(deps, manager, { recordNumber: ' 220.01.2025.202612114 ' }, 'Bulk');
    expect(result.bytes).toBe(2000);
    expect(restores(deps)).toEqual([{ op: 'requestRestore', key: keyOf(deposit, 'payments.xlsx'), tier: 'Bulk', days: 7 }]);
    expect(await getRetrieval(deps, result.retrievalId)).toMatchObject({
      depositId: deposit.depositId,
      label: '220.01.2025',
      files: [{ recordNumber: '220.01.2025.202612114', name: 'payments.xlsx', size: 2000 }],
    });
    const nowhere = await refusal(requestRetrieval(deps, manager, { recordNumber: '220.01.2025.202612119' }, 'Bulk'));
    expect(nowhere.status).toBe(404);
    expect(nowhere.message).toContain('220.01.2025.202612119');
    const notOne = await refusal(requestRetrieval(deps, manager, { recordNumber: '220.01.2025' }, 'Bulk'));
    expect(notOne.status).toBe(400);
    expect(notOne.message).toMatch(/not the record number of one file/);
    expect((await refusal(requestRetrieval(deps, manager, {}, 'Bulk'))).status).toBe(400);
    // A record number from another deposit is not found in this one.
    const other = await refusal(requestRetrieval(deps, manager, { depositId: deposit.depositId, recordNumber: '220.01.2025.202612111' }, 'Bulk'));
    expect(other.status).toBe(404);
  });

  it('gets a file of a deposit made before record numbers back by its name', async () => {
    const deps = newDeps();
    const old = await putOldSchemeDeposit(deps);
    const result = await requestRetrieval(deps, manager, { depositId: old.depositId, fileName: 'agenda 2018.pdf' }, 'Bulk');
    expect(restores(deps)).toEqual([{ op: 'requestRestore', key: old.keys[1], tier: 'Bulk', days: 7 }]);
    expect(await getRetrieval(deps, result.retrievalId)).toMatchObject({ label: 'rec-100-06-fy2018' });
  });

  it('is for the records manager only, and for complete deposits only', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    const open = await openDeposit(deps, staff, depositInput());
    expect((await refusal(requestRetrieval(deps, staff, { depositId: deposit.depositId }, 'Bulk'))).status).toBe(403);
    expect((await refusal(requestRetrieval(deps, manager, { depositId: open.depositId }, 'Bulk'))).status).toBe(409);
    expect((await refusal(requestRetrieval(deps, manager, { depositId: '20200101T000000Z-zzzz' }, 'Bulk'))).status).toBe(404);
    expect(restores(deps)).toEqual([]);
  });

  it('leaves one audit item and one _admin/ object', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    await requestRetrieval(deps, manager, { depositId: deposit.depositId }, 'Bulk');
    const audits = (await deps.index.scan('audit')).filter((i) => i.pk === 'audit');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'retrieval.requested', by: manager.email });
    expect([...deps.store.objects.keys()].filter((k) => k.startsWith('_admin/'))).toHaveLength(1);
  });
});

describe('onRestoreCompleted', () => {
  it('sends exactly one mail, and only after the last file', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    deps.mailer.sent.length = 0;
    const { retrievalId } = await requestRetrieval(deps, manager, { depositId: deposit.depositId }, 'Bulk');

    await restored(deps, keyOf(deposit, 'invoices.pdf'));
    await restored(deps, keyOf(deposit, 'invoices.pdf'));
    expect(deps.mailer.sent).toEqual([]);
    expect((await getRetrieval(deps, retrievalId)).status).toBe('pending');

    await Promise.all([restored(deps, keyOf(deposit, 'payments.xlsx')), restored(deps, keyOf(deposit, 'payments.xlsx'))]);
    await restored(deps, keyOf(deposit, 'payments.xlsx'));
    expect(deps.mailer.sent).toHaveLength(1);
    expect(deps.mailer.sent[0]!.to).toEqual([manager.email]);
    expect(deps.mailer.sent[0]!.subject).toContain(deposit.stem);
    expect(deps.mailer.sent[0]!.text).toContain(`https://archive.example.edu/admin.html#retrieval=${retrievalId}`);
    expect((await getRetrieval(deps, retrievalId)).status).toBe('ready');
  });

  it('finishes a request for one file of a deposit when that file alone comes back', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    deps.mailer.sent.length = 0;
    const whole = await requestRetrieval(deps, manager, { depositId: deposit.depositId }, 'Bulk');
    const one = await requestRetrieval(deps, manager, { recordNumber: deposit.files[1]!.recordNumber }, 'Standard');

    await restored(deps, keyOf(deposit, 'payments.xlsx'));
    expect((await getRetrieval(deps, one.retrievalId)).status).toBe('ready');
    expect((await getRetrieval(deps, whole.retrievalId)).status).toBe('pending');
    expect(deps.mailer.sent).toHaveLength(1);
    expect(deps.mailer.sent[0]!.subject).toBe('Ready to download: 220.01.2025.202612112');
    expect(deps.mailer.sent[0]!.text).toContain('payments.xlsx');
    expect(await retrievalDownloads(deps, manager, one.retrievalId)).toEqual([
      { recordNumber: '220.01.2025.202612112', name: 'payments.xlsx', url: expect.stringContaining('download') },
    ]);

    await restored(deps, keyOf(deposit, 'invoices.pdf'));
    expect((await getRetrieval(deps, whole.retrievalId)).status).toBe('ready');
    expect(deps.mailer.sent).toHaveLength(2);
    expect(deps.mailer.sent[1]!.text).toMatch(/220\.01\.2025\.202612111 +invoices\.pdf/);
  });

  it('ignores an object nobody asked for', async () => {
    const deps = newDeps();
    await onRestoreCompleted(deps, '000.00.2020/20200101T000000Z-zzzz/000.00.2020.202001011/x.pdf');
    expect(deps.mailer.sent).toEqual([]);
  });

  it('tells both when two requests wait for the same file', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    deps.mailer.sent.length = 0;
    const one = await requestRetrieval(deps, manager, { depositId: deposit.depositId, fileName: 'invoices.pdf' }, 'Bulk');
    const two = await requestRetrieval(deps, manager, { depositId: deposit.depositId, fileName: 'invoices.pdf' }, 'Bulk');
    await restored(deps, keyOf(deposit, 'invoices.pdf'));
    expect(deps.mailer.sent).toHaveLength(2);
    expect((await getRetrieval(deps, one.retrievalId)).status).toBe('ready');
    expect((await getRetrieval(deps, two.retrievalId)).status).toBe('ready');
  });

  it('is ready at once when the copies are already there', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    const first = await requestRetrieval(deps, manager, { depositId: deposit.depositId }, 'Bulk');
    await restored(deps, keyOf(deposit, 'invoices.pdf'));
    await restored(deps, keyOf(deposit, 'payments.xlsx'));
    deps.mailer.sent.length = 0;
    deps.clock.advance(2 * DAY);
    const second = await requestRetrieval(deps, manager, { depositId: deposit.depositId }, 'Bulk');
    expect(second.retrievalId).not.toBe(first.retrievalId);
    expect((await getRetrieval(deps, second.retrievalId)).status).toBe('ready');
    expect(deps.mailer.sent).toHaveLength(1);
  });
});

describe('retrievalDownloads', () => {
  it('refuses before the files are ready', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    const { retrievalId } = await requestRetrieval(deps, manager, { depositId: deposit.depositId }, 'Bulk');
    await restored(deps, keyOf(deposit, 'invoices.pdf'));
    expect((await refusal(retrievalDownloads(deps, manager, retrievalId))).status).toBe(409);
    expect(deps.store.calls.some((c) => c.op === 'downloadUrl')).toBe(false);
  });

  it('gives addresses that last at most 15 minutes, to the records manager only, for 7 days', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    const { retrievalId } = await requestRetrieval(deps, manager, { depositId: deposit.depositId }, 'Bulk');
    await restored(deps, keyOf(deposit, 'invoices.pdf'));
    await restored(deps, keyOf(deposit, 'payments.xlsx'));

    const downloads = await retrievalDownloads(deps, manager, retrievalId);
    expect(downloads.map((d) => d.name)).toEqual(['invoices.pdf', 'payments.xlsx']);
    const asked = deps.store.calls.filter((c) => c.op === 'downloadUrl');
    expect(asked).toHaveLength(2);
    expect(asked.every((c) => (c.seconds as number) <= 900 && (c.seconds as number) > 0)).toBe(true);
    expect(downloads[0]!.url).toContain(encodeURIComponent(keyOf(deposit, 'invoices.pdf')));

    expect((await refusal(retrievalDownloads(deps, staff, retrievalId))).status).toBe(403);
    expect((await refusal(retrievalDownloads(deps, manager, 'no-such-retrieval'))).status).toBe(404);
    deps.clock.advance(7 * DAY + 1000);
    expect((await refusal(retrievalDownloads(deps, manager, retrievalId))).status).toBe(410);
  });
});

describe('the retrieval routes', () => {
  it('request, list, show and hand out downloads', async () => {
    const deps = newDeps({ signInMode: 'college' });
    const deposit = await makeDeposit(deps);
    const call = async (method: string, path: string, body?: unknown) => {
      const result = await handler(
        {
          method,
          path,
          headers: {},
          query: {},
          body: body === undefined ? null : JSON.stringify(body),
          claims: { email: 'records@example.edu' },
        },
        deps,
      );
      return { status: result.status, body: JSON.parse(result.body) };
    };

    const asked = await call('POST', '/admin/retrievals', { depositId: deposit.depositId, tier: 'Bulk' });
    expect(asked.status).toBe(200);
    expect(asked.body.bytes).toBe(3000);
    expect((await call('POST', '/admin/retrievals', { depositId: deposit.depositId, tier: 'Fastest' })).status).toBe(400);
    expect((await call('GET', '/admin/retrievals')).body).toHaveLength(1);

    const waiting = await call('GET', `/admin/retrievals/${asked.body.retrievalId}`);
    expect(waiting.body).toMatchObject({ status: 'pending', downloads: [] });

    await restored(deps, keyOf(deposit, 'invoices.pdf'));
    await restored(deps, keyOf(deposit, 'payments.xlsx'));
    const ready = await call('GET', `/admin/retrievals/${asked.body.retrievalId}`);
    expect(ready.body.status).toBe('ready');
    expect(ready.body.downloads).toHaveLength(2);
  });
});
