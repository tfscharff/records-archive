import { describe, expect, it } from 'vitest';
import {
  changePasscode,
  comeDue,
  currentSchedules,
  exportCsv,
  find,
  liftHold,
  listHolds,
  loadSchedules,
  placeHold,
  setDispositionDate,
  voidDeposit,
} from '../../src/api/admin';
import { depositSummary, openDeposit } from '../../src/api/deposits';
import { handler } from '../../src/api/http';
import { memoryDeps, type MemoryDeps } from '../../src/api/memory';
import { ApiError } from '../../src/api/ports';
import { putOldSchemeDeposit } from '../../src/dev/server';
import { depositInput, makeDeposit, manager, newDeps, sampleSchedules, SHA, staff } from './helpers';

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error('Expected the call to be refused.');
}

const adminObjects = (deps: MemoryDeps) => [...deps.store.objects.keys()].filter((k) => k.startsWith('_admin/audit/'));
const auditItems = async (deps: MemoryDeps) => (await deps.index.scan('audit')).filter((i) => i.pk === 'audit');

/** Runs one change and checks it left exactly one audit item and one object under _admin/. */
async function audited<T>(deps: MemoryDeps, action: string, change: () => Promise<T>): Promise<T> {
  const itemsBefore = (await auditItems(deps)).length;
  const objectsBefore = adminObjects(deps).length;
  const result = await change();
  const items = await auditItems(deps);
  expect(items.length - itemsBefore).toBe(1);
  expect(adminObjects(deps).length - objectsBefore).toBe(1);
  const newest = items.at(-1)!;
  expect(newest).toMatchObject({ action, by: manager.email });
  const copy = JSON.parse(deps.store.objects.get(adminObjects(deps).at(-1)!)!.body!);
  expect(copy).toMatchObject({ action, by: manager.email, detail: newest.detail });
  return result;
}

const dean = { ...staff, department: "Dean's Office" };
const FAR = new Date('2040-01-01T00:00:00Z');

describe('find', () => {
  it('finds deposits by series and year with department and files, without touching archived objects', async () => {
    const deps = newDeps();
    const mine = await makeDeposit(deps);
    const theirs = await makeDeposit(deps, dean, { department: "Dean's Office", series: '220-02', year: 2025 });
    await makeDeposit(deps, staff, { year: 2024 });
    const callsBefore = deps.store.calls.length;

    const found = await find(deps, { number: '220.01.2025' });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      depositId: mine.depositId,
      stem: '220.01.2025',
      label: '220.01.2025',
      oldScheme: false,
      department: 'Business Office',
      status: 'complete',
      voided: false,
      onHold: false,
    });
    expect(found[0]!.match).toBeUndefined();
    expect(found[0]!.files).toEqual([
      { recordNumber: '220.01.2025.202612111', name: 'invoices.pdf', size: 1000, sha256: SHA, status: 'complete' },
      { recordNumber: '220.01.2025.202612112', name: 'payments.xlsx', size: 2000, sha256: SHA, status: 'complete' },
    ]);

    expect((await find(deps, { department: "Dean's Office" })).map((d) => d.depositId)).toEqual([theirs.depositId]);
    expect(await find(deps, { series: '220- 01' })).toHaveLength(2);
    expect(await find(deps, { fy: 2024 })).toHaveLength(1);
    expect(await find(deps, { series: '220-01', fy: 2025, department: 'Business Office' })).toHaveLength(1);
    expect(await find(deps, {})).toHaveLength(3);
    expect(await find(deps, { number: '999.99.2025' })).toEqual([]);
    expect(deps.store.calls.length).toBe(callsBefore);
  });

  it('finds the deposit that holds a whole record number, and marks that file, even pasted with spaces', async () => {
    const deps = newDeps();
    await makeDeposit(deps, staff, { year: 2024 });
    const wanted = await makeDeposit(deps);
    const found = await find(deps, { number: '  220.01.2025.202612114 \n' });
    expect(found.map((d) => d.depositId)).toEqual([wanted.depositId]);
    expect(found[0]!.match).toBe('220.01.2025.202612114');
    expect(await find(deps, { number: '220.01.2025.202612119' })).toEqual([]);
    // Other filters still apply.
    expect(await find(deps, { number: '220.01.2025.202612114', department: "Dean's Office" })).toEqual([]);
  });

  it('finds everything under a stem, or a shorter one, but not a number that only starts the same', async () => {
    const deps = newDeps();
    await makeDeposit(deps);
    await makeDeposit(deps, staff, { year: 2024 });
    await makeDeposit(deps, staff, { series: '220-03', year: 2023, yearKind: 'event' });
    await makeDeposit(deps, dean, { department: "Dean's Office", series: '220-02', year: 2025 });
    expect(await find(deps, { number: '220.01.2025' })).toHaveLength(1);
    expect(await find(deps, { number: '220.01' })).toHaveLength(2);
    expect(await find(deps, { number: ' 220 ' })).toHaveLength(4);
    expect(await find(deps, { number: '220.0' })).toEqual([]);
    expect(await find(deps, { number: '22' })).toEqual([]);
  });

  it('shows two departments that share a series and year side by side, and unfinished deposits as incomplete', async () => {
    const deps = newDeps();
    await makeDeposit(deps, staff, { series: '110-01', year: 2024 });
    await makeDeposit(deps, dean, { department: "Dean's Office", series: '110-01', year: 2024 });
    await openDeposit(deps, staff, depositInput({ series: '110-01', year: 2024 }));
    const found = await find(deps, { number: '110.01.2024' });
    expect(found.map((d) => d.department).sort()).toEqual(['Business Office', 'Business Office', "Dean's Office"]);
    expect(found.filter((d) => d.status === 'incomplete')).toHaveLength(1);
  });
});

describe('a deposit made before record numbers', () => {
  it('lists with its old code as stored, finds by that code or its series and year, and can be voided', async () => {
    const deps = newDeps();
    const old = await putOldSchemeDeposit(deps);
    await makeDeposit(deps);

    const all = await find(deps, {});
    const shown = all.find((d) => d.depositId === old.depositId)!;
    expect(shown).toMatchObject({ label: 'rec-100-06-fy2018', code: 'rec-100-06-fy2018', oldScheme: true, status: 'complete' });
    expect(shown.stem).toBeUndefined();
    expect(shown.files.map((f) => f.recordNumber)).toEqual(['rec-100-06-fy2018', 'rec-100-06-fy2018']);

    expect((await find(deps, { number: ' REC-100-06-FY2018 ' })).map((d) => d.depositId)).toEqual([old.depositId]);
    expect((await find(deps, { number: '100.06.2018' })).map((d) => d.depositId)).toEqual([old.depositId]);
    expect((await find(deps, { number: '100.06' })).map((d) => d.depositId)).toEqual([old.depositId]);

    await voidDeposit(deps, manager, old.depositId, 'Test deposit from the first install');
    expect((await find(deps, { number: 'rec-100-06-fy2018' }))[0]).toMatchObject({ voided: true });

    const csv = await exportCsv(deps, 'index');
    expect(csv.split('\r\n').filter((line) => line.startsWith('rec-100-06-fy2018,'))).toHaveLength(2);
    expect((await comeDue(deps, FAR)).map((d) => d.depositId)).not.toContain(old.depositId);
  });
});

describe('come due', () => {
  it('lists a deposit only once its date has passed', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    expect(deposit.dispositionDate).toBe('2031-06-30');
    expect(await comeDue(deps, new Date('2031-06-30T12:00:00Z'))).toEqual([]);
    const due = await comeDue(deps, new Date('2031-07-01T00:00:00Z'));
    expect(due.map((d) => d.depositId)).toEqual([deposit.depositId]);
    expect(due[0]!.disposition).toBe('Destroy securely');
  });

  it('leaves out permanent, void, undated and unfinished deposits', async () => {
    const deps = newDeps();
    await makeDeposit(deps, staff, { series: '110-01', year: 2024 });
    const mistake = await makeDeposit(deps);
    await voidDeposit(deps, manager, mistake.depositId, 'Wrong files');
    await makeDeposit(deps, dean, { department: "Dean's Office", series: '110-03', year: 2024, yearKind: 'event' });
    await openDeposit(deps, staff, depositInput({ year: 2024 }));
    expect(await comeDue(deps, FAR)).toEqual([]);
  });

  it('leaves out anything on hold by series and year, series or department, including later deposits', async () => {
    for (const scope of [{ stem: ' 220.01.2025 ' }, { series: '220- 01' }, { department: 'Business Office' }]) {
      const deps = newDeps();
      const before = await makeDeposit(deps);
      const holdId = await placeHold(deps, manager, scope, 'Legal claim');
      const after = await makeDeposit(deps);
      const other = await makeDeposit(deps, dean, { department: "Dean's Office", series: '220-02', year: 2025 });

      expect((await comeDue(deps, FAR)).map((d) => d.depositId)).toEqual([other.depositId]);
      const held = await find(deps, { number: '220.01.2025' });
      expect(held.every((d) => d.onHold && d.holds[0]!.reason === 'Legal claim')).toBe(true);

      await liftHold(deps, manager, holdId);
      expect((await comeDue(deps, FAR)).map((d) => d.depositId).sort()).toEqual(
        [before.depositId, after.depositId, other.depositId].sort(),
      );
      expect((await listHolds(deps))[0]).toMatchObject({ holdId, liftedBy: manager.email });
    }
  });

  it('uses a date the records manager sets', async () => {
    const deps = newDeps();
    const undated = await makeDeposit(deps, dean, {
      department: "Dean's Office",
      series: '110-03',
      year: 2024,
      yearKind: 'event',
    });
    await audited(deps, 'deposit.disposition', () => setDispositionDate(deps, manager, undated.depositId, '2030-06-30'));
    expect((await comeDue(deps, FAR)).map((d) => d.depositId)).toEqual([undated.depositId]);
    await setDispositionDate(deps, manager, undated.depositId, 'permanent');
    expect(await comeDue(deps, FAR)).toEqual([]);
    expect((await refusal(setDispositionDate(deps, manager, undated.depositId, '2030-02-31'))).status).toBe(400);
    expect((await refusal(setDispositionDate(deps, manager, '20200101T000000Z-zzzz', '2030-06-30'))).status).toBe(404);
  });
});

describe('holds and voids', () => {
  it('records each change once in the index and once under _admin/', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    const holdId = await audited(deps, 'hold.placed', () => placeHold(deps, manager, { series: '220-01' }, 'Audit'));
    await audited(deps, 'hold.lifted', () => liftHold(deps, manager, holdId));
    await audited(deps, 'deposit.voided', () => voidDeposit(deps, manager, deposit.depositId, 'Sent twice'));
    const voids = await deps.index.scan('void');
    expect(voids).toHaveLength(1);
    expect(voids[0]).toMatchObject({ depositId: deposit.depositId, reason: 'Sent twice', by: manager.email });
    const copies = adminObjects(deps).map((k) => JSON.parse(deps.store.objects.get(k)!.body!));
    expect(copies.map((c) => c.action)).toEqual(['hold.placed', 'hold.lifted', 'deposit.voided']);
    expect(copies[0].detail).toMatchObject({ holdId, scope: { series: '220-01' }, reason: 'Audit' });
    expect(copies[2].detail).toMatchObject({ depositId: deposit.depositId, reason: 'Sent twice' });
  });

  it('keeps a void deposit and its files, visible to the records manager only', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    const objects = deps.store.objects.size;
    await voidDeposit(deps, manager, deposit.depositId, 'Wrong series');
    expect(deps.store.objects.size).toBe(objects + 1);
    expect(await depositSummary(deps, 'Business Office')).toEqual({});
    const found = await find(deps, { number: deposit.stem });
    expect(found[0]).toMatchObject({ voided: true, voidReason: 'Wrong series', status: 'complete' });
    expect((await refusal(voidDeposit(deps, manager, deposit.depositId, 'Again'))).status).toBe(409);
    expect((await refusal(voidDeposit(deps, manager, '20200101T000000Z-zzzz', 'Nothing'))).status).toBe(404);
  });

  it('refuses a hold with no reason, no scope, more than one scope or a bad series and year', async () => {
    const deps = newDeps();
    expect((await refusal(placeHold(deps, manager, { series: '220-01' }, '  '))).status).toBe(400);
    expect((await refusal(placeHold(deps, manager, {}, 'Reason'))).status).toBe(400);
    expect((await refusal(placeHold(deps, manager, { series: '220-01', department: 'Business Office' }, 'Reason'))).status).toBe(400);
    expect((await refusal(placeHold(deps, manager, { stem: '220.01' }, 'Reason'))).status).toBe(400);
    expect((await refusal(placeHold(deps, manager, { stem: 'rec-220-01-fy2025' }, 'Reason'))).status).toBe(400);
    expect((await refusal(placeHold(deps, manager, { code: 'rec-220-01-fy2025' }, 'Reason'))).status).toBe(400);
    const oneFile = await refusal(placeHold(deps, manager, { stem: '220.01.2025.202612111' }, 'Reason'));
    expect(oneFile.message).toMatch(/one file/);
    expect((await refusal(liftHold(deps, manager, 'no-such-hold'))).status).toBe(404);
    expect(await listHolds(deps)).toEqual([]);
  });

  it('refuses every change from a staff session', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    const refused = [
      await refusal(placeHold(deps, staff, { series: '220-01' }, 'Reason')),
      await refusal(liftHold(deps, staff, 'x')),
      await refusal(voidDeposit(deps, staff, deposit.depositId, 'Reason')),
      await refusal(setDispositionDate(deps, staff, deposit.depositId, 'permanent')),
      await refusal(loadSchedules(deps, staff, '{}')),
      await refusal(changePasscode(deps, staff, 'Business Office', 'blue-kettle-42')),
    ];
    expect(refused.map((e) => e.status)).toEqual([403, 403, 403, 403, 403, 403]);
    expect(await auditItems(deps)).toEqual([]);
  });
});

describe('schedules', () => {
  function stored(): MemoryDeps {
    const deps = memoryDeps(async () => currentSchedules(deps));
    return deps;
  }

  it('answers plainly before any schedules are loaded', async () => {
    const error = await refusal(currentSchedules(stored()));
    expect(error.status).toBe(503);
  });

  it('changes nothing when the file has errors', async () => {
    const deps = stored();
    await loadSchedules(deps, manager, JSON.stringify(sampleSchedules('v1')));
    const objects = deps.store.objects.size;
    const items = deps.index.items.size;

    const broken = sampleSchedules('v2');
    broken.series.push({ ...broken.series[0]! });
    const result = await loadSchedules(deps, manager, JSON.stringify(broken));
    expect(result.errors).toHaveLength(1);
    expect(result.counts).toBeUndefined();
    expect((await loadSchedules(deps, manager, '{not json')).errors).toHaveLength(1);
    const wrongShape = await loadSchedules(deps, manager, JSON.stringify({ version: 'v3', college: 'Example College' }));
    expect(wrongShape.errors.length).toBeGreaterThan(0);
    expect(wrongShape.errors[0]).toContain('series');

    expect((await currentSchedules(deps)).version).toBe('v1');
    expect(deps.store.objects.size).toBe(objects);
    expect(deps.index.items.size).toBe(items);
  });

  it('stores a good file as the one in use and keeps the old one', async () => {
    const deps = stored();
    const first = await audited(deps, 'schedules.loaded', () =>
      loadSchedules(deps, manager, JSON.stringify(sampleSchedules('v1'))),
    );
    expect(first.errors).toEqual([]);
    expect(first.warnings).toHaveLength(3);
    // The sample has 12 series and 3 departments, with 8, 6 and 5 lines.
    expect(first.counts).toEqual({ series: 12, departments: 3, lines: 19 });
    const audit = (await auditItems(deps)).at(-1)!;
    expect(audit.detail).toMatchObject({ series: 12, departments: 3, lines: 19, warnings: 3 });
    deps.clock.advance(60 * 1000);

    const changed = sampleSchedules('v2');
    const line = changed.departments[0]!.lines.find((l) => l.number === '220-01')!;
    line.total = '10 FY';
    line.disposition = 'Send to the college archives for review';
    await loadSchedules(deps, manager, JSON.stringify(changed));

    expect((await currentSchedules(deps)).version).toBe('v2');
    const loads = (await deps.index.scan('schedules')).filter((i) => i.sk.startsWith('load#'));
    expect(loads.map((l) => l.version)).toEqual(['v1', 'v2']);
    const old = JSON.parse((await deps.store.getText(String(loads[0]!.key)))!);
    expect(old.version).toBe('v1');
    expect(old.departments[0].lines.find((l: { number: string }) => l.number === '220-01').total).toBe('7 FY');
  });

  it('works rules out again from the wording, whatever the file says', async () => {
    const deps = stored();
    const tampered = sampleSchedules('v1') as unknown as { departments: { lines: { rules: unknown }[] }[] };
    tampered.departments[0]!.lines[0]!.rules = { active: { kind: 'permanent' } };
    await loadSchedules(deps, manager, JSON.stringify(tampered));
    expect((await currentSchedules(deps)).departments[0]!.lines[0]!.rules).toEqual(
      sampleSchedules().departments[0]!.lines[0]!.rules,
    );
  });

  it('leaves a deposit made before a schedules change with its original values', async () => {
    const deps = stored();
    await loadSchedules(deps, manager, JSON.stringify(sampleSchedules('v1')));
    const before = await makeDeposit(deps);

    const changed = sampleSchedules('v2');
    const line = changed.departments[0]!.lines.find((l) => l.number === '220-01')!;
    line.total = '10 FY';
    line.disposition = 'Send to the college archives for review';
    await loadSchedules(deps, manager, JSON.stringify(changed));
    const after = await makeDeposit(deps);

    const [old, fresh] = [
      (await find(deps, { number: before.stem })).find((d) => d.depositId === before.depositId)!,
      (await find(deps, { number: after.stem })).find((d) => d.depositId === after.depositId)!,
    ];
    expect(old).toMatchObject({
      schedulesVersion: 'v1',
      dispositionDate: '2031-06-30',
      disposition: 'Destroy securely',
      retention: { total: '7 FY' },
    });
    expect(fresh).toMatchObject({
      schedulesVersion: 'v2',
      dispositionDate: '2034-06-30',
      disposition: 'Send to the college archives for review',
      retention: { total: '10 FY' },
    });
  });
});

describe('passcodes', () => {
  it('records that a passcode changed, never the passcode', async () => {
    const deps = newDeps();
    await audited(deps, 'passcode.set', () => changePasscode(deps, manager, 'Business Office', 'blue-kettle-42'));
    expect(JSON.stringify([...deps.store.objects.values()])).not.toContain('blue-kettle-42');
    expect(JSON.stringify([...deps.index.items.values()])).not.toContain('blue-kettle-42');
  });
});

describe('exportCsv', () => {
  it('escapes commas, quotes and newlines, and disarms formulas', async () => {
    const deps = newDeps();
    await makeDeposit(deps, staff, { title: 'Invoices, "paid"\nand filed', note: '=SUM(A1:A9)' });
    const csv = await exportCsv(deps, 'index');
    const [header, ...rest] = csv.replace(/^﻿/, '').split('\r\n');
    expect(header!.split(',').slice(0, 6)).toEqual(['record_number', 'file_name', 'file_bytes', 'file_sha256', 'series_and_year', 'deposit_id']);
    const rows = rest.join('\r\n');
    expect(rows).toContain('"Invoices, ""paid""\nand filed"');
    expect(rows).toContain("'=SUM(A1:A9)");
    expect(rows).not.toContain('rec-');
  });

  it('has one row for each file, starting with its record number', async () => {
    const deps = newDeps();
    const deposit = await makeDeposit(deps);
    const lines = (await exportCsv(deps, 'index')).replace(/^﻿/, '').trimEnd().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(new RegExp(`^220\\.01\\.2025\\.202612111,invoices\\.pdf,1000,${SHA},220\\.01\\.2025,${deposit.depositId},`));
    expect(lines[2]).toMatch(/^220\.01\.2025\.202612112,payments\.xlsx,2000,/);
  });

  it('exports the whole index, or only what has come due', async () => {
    const deps = newDeps();
    await makeDeposit(deps);
    await makeDeposit(deps, staff, { series: '110-01', year: 2024 });
    // Two deposits of two files each: one row per file.
    const lines = (text: string) => text.trimEnd().split('\r\n').length - 1;
    expect(lines(await exportCsv(deps, 'index'))).toBe(4);
    expect(lines(await exportCsv(deps, 'due'))).toBe(0);
    deps.clock.advance(6 * 365 * 24 * 60 * 60 * 1000);
    expect(lines(await exportCsv(deps, 'due'))).toBe(2);
  });
});

describe('the records manager routes', () => {
  async function call(deps: MemoryDeps, method: string, path: string, body?: unknown, query: Record<string, string> = {}) {
    const result = await handler(
      {
        method,
        path,
        headers: {},
        query,
        body: body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body),
        claims: { email: 'records@example.edu', name: 'Records Manager' },
      },
      deps,
    );
    const isJson = result.headers['content-type']!.startsWith('application/json');
    return { status: result.status, body: isJson ? JSON.parse(result.body) : result.body, headers: result.headers };
  }

  it('cover find, holds, void, disposition, due, export, schedules and passcodes', async () => {
    const deps = newDeps({ signInMode: 'college' });
    deps.schedules = async () => currentSchedules(deps);
    const loaded = await call(deps, 'PUT', '/admin/schedules', JSON.stringify(sampleSchedules('v1')));
    expect(loaded.body).toMatchObject({ loaded: true, errors: [], counts: { series: 12, departments: 3, lines: 19 } });
    const deposit = await makeDeposit(deps, manager);

    const found = await call(deps, 'GET', '/admin/find', undefined, { number: deposit.files[0]!.recordNumber });
    expect(found.body).toHaveLength(1);
    expect((await call(deps, 'GET', '/admin/find', undefined, { fy: 'last year' })).status).toBe(400);

    const hold = await call(deps, 'POST', '/admin/holds', { series: '220-01', reason: 'Audit' });
    expect(hold.status).toBe(200);
    expect((await call(deps, 'GET', '/admin/holds')).body).toHaveLength(1);
    expect((await call(deps, 'POST', '/admin/holds', { series: '220-01' })).status).toBe(400);
    expect((await call(deps, 'DELETE', `/admin/holds/${hold.body.holdId}`)).status).toBe(200);

    const date = await call(deps, 'PUT', `/admin/deposits/${deposit.depositId}/disposition`, { date: '2020-06-30' });
    expect(date.status).toBe(200);
    expect((await call(deps, 'GET', '/admin/due')).body).toHaveLength(1);

    const csv = await call(deps, 'GET', '/admin/export', undefined, { which: 'due' });
    expect(csv.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(csv.headers['content-disposition']).toMatch(/attachment; filename="records-due-\d{4}-\d{2}-\d{2}\.csv"/);
    expect(csv.body).toContain(deposit.stem);

    expect((await call(deps, 'POST', `/admin/deposits/${deposit.depositId}/void`, { reason: 'Mistake' })).status).toBe(200);
    expect((await call(deps, 'GET', '/admin/due')).body).toEqual([]);

    // Passcodes are not used when the college has its own sign-in.
    expect((await call(deps, 'PUT', '/admin/passcodes', { department: 'Business Office', passcode: 'blue-kettle-42' })).status).toBe(404);
    const bad = await call(deps, 'PUT', '/admin/schedules', '{"version":"v2"}');
    expect(bad.body.loaded).toBe(false);
    expect(bad.body.errors.length).toBeGreaterThan(0);
  });
});
