import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { completeDeposit, completeFile, depositSummary, openDeposit, partUrls } from '../../src/api/deposits';
import { ApiError, PART_SIZE } from '../../src/api/ports';
import { manifestKey } from '../../src/shared/code';
import { depositInput, makeDeposit, manager, newDeps, sendFile, SHA, staff } from './helpers';

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error('Expected the call to be refused.');
}

describe('openDeposit', () => {
  it('refuses a series that is not on the department list', async () => {
    const deps = newDeps();
    const error = await refusal(openDeposit(deps, staff, depositInput({ series: '330-01' })));
    expect(error.status).toBe(400);
    expect(error.message).toMatch(/not on .*Business Office/);
    expect(deps.store.calls).toEqual([]);
  });

  it('refuses a series that is never moved to storage', async () => {
    const error = await refusal(openDeposit(newDeps(), staff, depositInput({ series: '110-04' })));
    expect(error.status).toBe(400);
    expect(error.message).toMatch(/not moved to storage/);
  });

  it('refuses a file over the size limit, naming it', async () => {
    const deps = newDeps({ maxFileBytes: 1500 });
    const error = await refusal(openDeposit(deps, staff, depositInput()));
    expect(error.status).toBe(400);
    expect(error.message).toContain('payments.xlsx');
    expect(error.message).toMatch(/larger than/);
  });

  it('refuses a deposit over the total limit', async () => {
    const error = await refusal(openDeposit(newDeps({ maxDepositBytes: 2500 }), staff, depositInput()));
    expect(error.status).toBe(400);
    expect(error.message).toMatch(/together/);
  });

  it('refuses more files than the limit', async () => {
    const error = await refusal(openDeposit(newDeps({ maxFiles: 1 }), staff, depositInput()));
    expect(error.status).toBe(400);
    expect(error.message).toMatch(/at most 1 file/);
  });

  it('stores two files with the same name apart, each under its own record number', async () => {
    const deps = newDeps();
    const files = [
      { name: 'scan.pdf', size: 10 },
      { name: 'scan.pdf', size: 20 },
    ];
    const opened = await openDeposit(deps, staff, depositInput({ files }));
    const keys = deps.store.calls.filter((c) => c.op === 'startUpload').map((c) => c.key);
    expect(keys).toEqual([
      `220.01.2025/${opened.depositId}/220.01.2025.202612111/scan.pdf`,
      `220.01.2025/${opened.depositId}/220.01.2025.202612112/scan.pdf`,
    ]);
  });

  it('refuses an empty file, no files, a year in the future and the wrong kind of year', async () => {
    const deps = newDeps();
    expect((await refusal(openDeposit(deps, staff, depositInput({ files: [{ name: 'a.pdf', size: 0 }] })))).status).toBe(400);
    expect((await refusal(openDeposit(deps, staff, depositInput({ files: [] })))).status).toBe(400);
    expect((await refusal(openDeposit(deps, staff, depositInput({ year: 2028 })))).status).toBe(400);
    expect((await refusal(openDeposit(deps, staff, depositInput({ yearKind: 'event' })))).status).toBe(400);
    expect(deps.store.calls).toEqual([]);
  });

  it('refuses a staff session fixed to another department', async () => {
    const error = await refusal(openDeposit(newDeps(), staff, depositInput({ department: 'Student Life', series: '330-02' })));
    expect(error.status).toBe(403);
  });

  it('opens a deposit with a record number for each file and one archive upload per file', async () => {
    const deps = newDeps();
    const opened = await openDeposit(deps, staff, depositInput());
    expect(opened.stem).toBe('220.01.2025');
    expect(opened.depositId).toMatch(/^20261211T153000Z-[a-z0-9]{4}$/);
    expect(opened.partSize).toBe(PART_SIZE);
    expect(opened.dispositionDate).toBe('2031-06-30');
    expect(opened.files).toEqual([
      { fileId: 'f001', name: 'invoices.pdf', recordNumber: '220.01.2025.202612111' },
      { fileId: 'f002', name: 'payments.xlsx', recordNumber: '220.01.2025.202612112' },
    ]);
    const starts = deps.store.calls.filter((c) => c.op === 'startUpload');
    expect(starts).toEqual([
      { op: 'startUpload', key: `220.01.2025/${opened.depositId}/220.01.2025.202612111/invoices.pdf`, storageClass: 'DEEP_ARCHIVE' },
      { op: 'startUpload', key: `220.01.2025/${opened.depositId}/220.01.2025.202612112/payments.xlsx`, storageClass: 'DEEP_ARCHIVE' },
    ]);
  });

  it('records the department line, not the functional schedule line', async () => {
    const deps = newDeps();
    const dean = { ...staff, department: "Dean's Office" };
    const opened = await makeDeposit(deps, dean, { department: "Dean's Office", series: '220-02', year: 2025 });
    const item = (await deps.index.get(`deposit#${opened.depositId}`, 'deposit'))!;
    expect(item.seriesName).toBe('Department Budget Files');
    expect(item.retention).toEqual({ active: 'Current FY + 1', inactive: '1 FY', total: '3 FY' });
    expect(item.dispositionDate).toBe('2027-06-30');
  });

  it('takes the fiscal year of the event for an event series', async () => {
    const deps = newDeps();
    const opened = await openDeposit(deps, staff, depositInput({ series: '220-03', year: 2023, yearKind: 'event' }));
    expect(opened.stem).toBe('220.03.2023');
    expect(opened.files[0]!.recordNumber).toBe('220.03.2023.202612111');
    expect(opened.dispositionDate).toBe('2030-06-30');
  });

  it('takes the year the records are from for a year-based series, even with an event year given', async () => {
    const deps = newDeps();
    const opened = await openDeposit(deps, staff, depositInput({ year: 2024, eventYear: 2026 }));
    expect(opened.stem).toBe('220.01.2024');
  });

  it('leaves the date to the records manager when the schedule wording cannot be read', async () => {
    const deps = newDeps();
    const dean = { ...staff, department: "Dean's Office" };
    const opened = await openDeposit(
      deps,
      dean,
      depositInput({ department: "Dean's Office", series: '110-03', year: 2024, yearKind: 'event' }),
    );
    expect(opened.dispositionDate).toBeNull();
  });
});

describe('record numbers', () => {
  const files = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `page ${i + 1}.pdf`, size: 10 }));
  const numbers = (opened: { files: { recordNumber: string }[] }) => opened.files.map((f) => f.recordNumber);

  it('numbers three files sent today for one series and year, then a file of another series takes the next number', async () => {
    const deps = newDeps();
    const first = await openDeposit(deps, staff, depositInput({ year: 2018, files: files(3) }));
    expect(numbers(first)).toEqual(['220.01.2018.202612111', '220.01.2018.202612112', '220.01.2018.202612113']);
    const later = await openDeposit(deps, staff, depositInput({ series: '220-03', year: 2023, yearKind: 'event', files: files(1) }));
    expect(numbers(later)).toEqual(['220.03.2023.202612114']);
  });

  it('carries on past nine with no padding: the tenth and eleventh files of the day', async () => {
    const deps = newDeps();
    await openDeposit(deps, staff, depositInput({ files: files(9) }));
    const next = await openDeposit(deps, staff, depositInput({ year: 2018, files: files(2) }));
    expect(numbers(next)).toEqual(['220.01.2018.2026121110', '220.01.2018.2026121111']);
  });

  it('gives two deposits opened at the same moment blocks that do not overlap', async () => {
    const deps = newDeps();
    const [a, b] = await Promise.all([
      openDeposit(deps, staff, depositInput({ files: files(3) })),
      openDeposit(deps, staff, depositInput({ files: files(4) })),
    ]);
    const all = [...numbers(a), ...numbers(b)].map((n) => Number(n.slice('220.01.2025.20261211'.length)));
    expect(new Set(all).size).toBe(7);
    expect(all.sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    for (const block of [a, b]) {
      const ns = numbers(block).map((n) => Number(n.slice(-1)));
      expect(ns).toEqual(ns.map((_, i) => ns[0]! + i));
    }
  });

  it('dates a file by the college clock: 03:30 UTC on 12 December is still 11 December in New York', async () => {
    const deps = newDeps();
    deps.clock.time = new Date('2026-12-12T03:30:00Z');
    const late = await openDeposit(deps, staff, depositInput({ files: files(1) }));
    expect(numbers(late)).toEqual(['220.01.2025.202612111']);
    deps.clock.time = new Date('2026-12-12T05:00:00Z');
    const nextDay = await openDeposit(deps, staff, depositInput({ files: files(1) }));
    expect(numbers(nextDay)).toEqual(['220.01.2025.202612121']);
  });

  it('follows the time zone setting', async () => {
    const deps = newDeps({ timeZone: 'Europe/London' });
    deps.clock.time = new Date('2026-12-12T03:30:00Z');
    expect(numbers(await openDeposit(deps, staff, depositInput({ files: files(1) })))).toEqual(['220.01.2025.202612121']);
    const west = newDeps({ timeZone: 'America/Los_Angeles' });
    west.clock.time = new Date('2026-12-12T06:30:00Z');
    expect(numbers(await openDeposit(west, staff, depositInput({ files: files(1) })))).toEqual(['220.01.2025.202612111']);
  });

  it('skips the numbers of a deposit that is never finished', async () => {
    const deps = newDeps();
    await openDeposit(deps, staff, depositInput({ files: files(2) }));
    const done = await makeDeposit(deps, staff, { files: files(1) });
    expect(numbers(done)).toEqual(['220.01.2025.202612113']);
  });

  it('keeps the running count in one index item per day, changed only by adding to it', async () => {
    const deps = newDeps();
    await openDeposit(deps, staff, depositInput({ files: files(3) }));
    expect(await deps.index.get('counter#20261211', 'files')).toMatchObject({ kind: 'counter', last: 3 });
  });
});

describe('sending files', () => {
  it('refuses part addresses and completion for a deposit that is not yours, the same as for one that does not exist', async () => {
    const deps = newDeps();
    const opened = await openDeposit(deps, staff, depositInput());
    const other = { ...staff, email: 'other@example.edu' };
    const otherDepartment = { ...staff, department: 'Student Life' };
    const a = await refusal(partUrls(deps, other, opened.depositId, 'f001', [1], { 1: 'x' }));
    const b = await refusal(partUrls(deps, otherDepartment, opened.depositId, 'f001', [1], { 1: 'x' }));
    const c = await refusal(partUrls(deps, staff, '20200101T000000Z-zzzz', 'f001', [1], { 1: 'x' }));
    const d = await refusal(completeDeposit(deps, other, opened.depositId));
    expect([a.status, b.status, c.status, d.status]).toEqual([403, 403, 403, 403]);
    expect(new Set([a.message, b.message, c.message, d.message]).size).toBe(1);
  });

  it('refuses part numbers the file does not have, and more than 10 at once', async () => {
    const deps = newDeps();
    const opened = await openDeposit(deps, staff, depositInput());
    expect((await refusal(partUrls(deps, staff, opened.depositId, 'f001', [2], { 2: 'x' }))).status).toBe(400);
    expect((await refusal(partUrls(deps, staff, opened.depositId, 'f001', [0], { 0: 'x' }))).status).toBe(400);
    const eleven = Array.from({ length: 11 }, (_, i) => i + 1);
    expect((await refusal(partUrls(deps, staff, opened.depositId, 'f001', eleven, {}))).status).toBe(400);
    expect((await refusal(partUrls(deps, staff, opened.depositId, 'f009', [1], { 1: 'x' }))).status).toBe(400);
  });

  it('refuses to complete a file with parts missing or a bad checksum', async () => {
    const deps = newDeps();
    const big = [{ name: 'big.zip', size: PART_SIZE + 5 }];
    const opened = await openDeposit(deps, staff, depositInput({ files: big }));
    const one = [{ n: 1, etag: '"e"', checksum: 'x' }];
    expect((await refusal(completeFile(deps, staff, opened.depositId, 'f001', one, SHA))).status).toBe(400);
    expect((await refusal(completeFile(deps, staff, opened.depositId, 'f001', one, 'not-a-checksum'))).status).toBe(400);
    expect(deps.store.calls.some((c) => c.op === 'finishUpload')).toBe(false);
  });

  it('completes a file once, even if asked twice', async () => {
    const deps = newDeps();
    const opened = await openDeposit(deps, staff, depositInput());
    await sendFile(deps, staff, opened.depositId, 'f001', 1000);
    await completeFile(deps, staff, opened.depositId, 'f001', [{ n: 1, etag: '"x"', checksum: 'y' }], SHA);
    expect(deps.store.calls.filter((c) => c.op === 'finishUpload')).toHaveLength(1);
  });
});

describe('completeDeposit', () => {
  it('is refused before every file is complete', async () => {
    const deps = newDeps();
    const opened = await openDeposit(deps, staff, depositInput());
    await sendFile(deps, staff, opened.depositId, 'f001', 1000);
    const error = await refusal(completeDeposit(deps, staff, opened.depositId));
    expect(error.status).toBe(409);
    expect(await deps.store.exists(manifestKey(opened.stem, opened.depositId))).toBe(false);
    expect(deps.mailer.sent).toEqual([]);
  });

  it('shows an unfinished deposit as incomplete in the index', async () => {
    const deps = newDeps();
    const opened = await openDeposit(deps, staff, depositInput());
    const items = await deps.index.scan('deposit');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ depositId: opened.depositId, status: 'incomplete' });
  });

  it('writes the manifest, the index entry and one notice', async () => {
    const deps = newDeps();
    const opened = await makeDeposit(deps, staff, {
      dateFrom: '2024-07-01',
      dateTo: '2024-12-31',
      note: 'First half only',
    });

    const manifest = JSON.parse((await deps.store.getText(manifestKey(opened.stem, opened.depositId)))!);
    expect(manifest).toMatchObject({
      manifestVersion: 2,
      recordStem: '220.01.2025',
      depositId: opened.depositId,
      college: 'Example College',
      series: { number: '220-01', name: 'Invoices and Payments' },
      department: 'Business Office',
      fiscalYear: 2025,
      yearKind: 'records',
      title: 'Paid invoices, July to June',
      dateFrom: '2024-07-01',
      dateTo: '2024-12-31',
      note: 'First half only',
      uploader: { name: 'Sam Sample', email: 'sam@example.edu', verified: false },
      completedAt: '2026-12-11T15:30:00.000Z',
      disposition: { method: 'Destroy securely', date: '2031-06-30' },
      retention: { active: 'Current FY + 1', inactive: '5 FY', total: '7 FY' },
      schedulesVersion: 'sample-1',
    });
    const folder = `220.01.2025/${opened.depositId}`;
    expect(manifest.files).toEqual([
      { recordNumber: '220.01.2025.202612111', name: 'invoices.pdf', size: 1000, sha256: SHA, key: `${folder}/220.01.2025.202612111/invoices.pdf` },
      { recordNumber: '220.01.2025.202612112', name: 'payments.xlsx', size: 2000, sha256: SHA, key: `${folder}/220.01.2025.202612112/payments.xlsx` },
    ]);
    // The manifest sits beside the files, in the standard class so it can be read at once.
    expect(deps.store.objects.get(`${folder}/manifest.json`)!.storageClass).toBe('STANDARD');
    expect(deps.store.objects.get(`${folder}/220.01.2025.202612111/invoices.pdf`)!.storageClass).toBe('DEEP_ARCHIVE');

    const deposits = await deps.index.scan('deposit');
    expect(deposits).toHaveLength(1);
    expect(deposits[0]).toMatchObject({
      status: 'complete',
      stem: '220.01.2025',
      dispositionDate: '2031-06-30',
      fileCount: 2,
      totalBytes: 3000,
    });

    expect(deps.mailer.sent).toHaveLength(1);
    expect(deps.mailer.sent[0]!.to.sort()).toEqual(
      ['liaison.business@example.edu', 'records@example.edu', 'sam@example.edu'].sort(),
    );
    expect(deps.mailer.sent[0]!.subject).toContain('220.01.2025');
    expect(deps.mailer.sent[0]!.text).toMatch(/220\.01\.2025\.202612111 +invoices\.pdf/);
    expect(deps.mailer.sent[0]!.text).toMatch(/220\.01\.2025\.202612112 +payments\.xlsx/);
    expect(deps.mailer.sent[0]!.text).not.toMatch(/rec-|record code/i);
  });

  it('answers with every file and its record number', async () => {
    const deps = newDeps();
    const opened = await openDeposit(deps, staff, depositInput());
    await sendFile(deps, staff, opened.depositId, 'f001', 1000);
    await sendFile(deps, staff, opened.depositId, 'f002', 2000);
    expect(await completeDeposit(deps, staff, opened.depositId)).toEqual({
      stem: '220.01.2025',
      files: [
        { name: 'invoices.pdf', recordNumber: '220.01.2025.202612111' },
        { name: 'payments.xlsx', recordNumber: '220.01.2025.202612112' },
      ],
      noticeSent: true,
    });
  });

  it('lists every file in the notice, however many there are', async () => {
    const deps = newDeps();
    const files = Array.from({ length: 120 }, (_, i) => ({ name: `page ${i + 1}.pdf`, size: 10 }));
    await makeDeposit(deps, staff, { files });
    expect(deps.mailer.sent[0]!.text).toContain('220.01.2025.20261211120  page 120.pdf');
  });

  it('sends one notice to an address that has more than one role', async () => {
    const deps = newDeps({ managerEmails: ['Liaison.Business@example.edu', 'sam@example.edu'] });
    await makeDeposit(deps);
    expect(deps.mailer.sent).toHaveLength(1);
    expect(deps.mailer.sent[0]!.to).toHaveLength(2);
  });

  it('writes one manifest and sends one notice when asked twice', async () => {
    const deps = newDeps();
    const opened = await makeDeposit(deps);
    const again = await completeDeposit(deps, staff, opened.depositId);
    expect(again).toMatchObject({ stem: opened.stem, noticeSent: true });
    const [first, second] = await Promise.all([
      completeDeposit(deps, staff, opened.depositId),
      completeDeposit(deps, staff, opened.depositId),
    ]);
    expect(first).toEqual(second);
    const manifests = deps.store.calls.filter((c) => c.op === 'putText' && c.key.endsWith('manifest.json'));
    expect(manifests).toHaveLength(1);
    expect(deps.mailer.sent).toHaveLength(1);
    expect(await deps.index.scan('deposit')).toHaveLength(1);
  });

  it('writes one manifest when two completion calls arrive together', async () => {
    const deps = newDeps();
    const opened = await openDeposit(deps, staff, depositInput());
    await sendFile(deps, staff, opened.depositId, 'f001', 1000);
    await sendFile(deps, staff, opened.depositId, 'f002', 2000);
    await Promise.all([
      completeDeposit(deps, staff, opened.depositId),
      completeDeposit(deps, staff, opened.depositId),
    ]);
    expect(deps.store.calls.filter((c) => c.op === 'putText')).toHaveLength(1);
    expect(deps.mailer.sent).toHaveLength(1);
  });

  it('finishes a completion that was cut off part way', async () => {
    const deps = newDeps();
    const opened = await openDeposit(deps, staff, depositInput());
    await sendFile(deps, staff, opened.depositId, 'f001', 1000);
    await sendFile(deps, staff, opened.depositId, 'f002', 2000);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const send = deps.mailer.send.bind(deps.mailer);
    deps.mailer.send = async () => {
      throw new Error('mail is down');
    };
    // The files are safe, so the deposit succeeds; only the notice is missing.
    expect(await completeDeposit(deps, staff, opened.depositId)).toMatchObject({ stem: opened.stem, noticeSent: false });
    deps.mailer.send = send;
    // Straight away the first attempt may still be running, so nothing is done twice.
    await completeDeposit(deps, staff, opened.depositId);
    expect(deps.mailer.sent).toHaveLength(0);
    deps.clock.advance(11 * 60 * 1000);
    expect(await completeDeposit(deps, staff, opened.depositId)).toMatchObject({ stem: opened.stem, noticeSent: true });
    expect(deps.mailer.sent).toHaveLength(1);
    expect(deps.store.calls.filter((c) => c.op === 'putText')).toHaveLength(1);
    expect((await deps.index.scan('deposit'))[0]).toMatchObject({ status: 'complete' });
  });

  it('gives a second deposit of the same series and year its own folder and the next numbers', async () => {
    const deps = newDeps();
    const first = await makeDeposit(deps);
    const second = await makeDeposit(deps);
    expect(second.stem).toBe(first.stem);
    expect(second.depositId).not.toBe(first.depositId);
    expect(second.files.map((f) => f.recordNumber)).toEqual(['220.01.2025.202612113', '220.01.2025.202612114']);
    const keys = [...deps.store.objects.keys()];
    expect(new Set(keys).size).toBe(6);
    expect(keys.filter((k) => k.startsWith(`${first.stem}/${first.depositId}/`))).toHaveLength(3);
    expect(keys.filter((k) => k.startsWith(`${second.stem}/${second.depositId}/`))).toHaveLength(3);
  });

  it('lets the records manager complete a deposit for someone', async () => {
    const deps = newDeps();
    const opened = await openDeposit(deps, staff, depositInput());
    await sendFile(deps, staff, opened.depositId, 'f001', 1000);
    await sendFile(deps, staff, opened.depositId, 'f002', 2000);
    expect(await completeDeposit(deps, manager, opened.depositId)).toMatchObject({ stem: opened.stem });
  });
});

describe('depositSummary', () => {
  it('counts only complete deposits that are not void, for one department', async () => {
    const deps = newDeps();
    await makeDeposit(deps);
    await makeDeposit(deps);
    await makeDeposit(deps, staff, { year: 2024 });
    const voided = await makeDeposit(deps, staff, { year: 2023 });
    await deps.index.put({ pk: `deposit#${voided.depositId}`, sk: 'void', kind: 'void', depositId: voided.depositId });
    await openDeposit(deps, staff, depositInput({ year: 2022 }));
    const dean = { ...staff, department: "Dean's Office" };
    await makeDeposit(deps, dean, { department: "Dean's Office", series: '220-02', year: 2025 });

    expect(await depositSummary(deps, 'Business Office')).toEqual({ '220-01': { 2025: 2, 2024: 1 } });
    expect(await depositSummary(deps, "Dean's Office")).toEqual({ '220-02': { 2025: 1 } });
    expect(await depositSummary(deps, 'Student Life')).toEqual({});
  });
});
