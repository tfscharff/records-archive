import { readFileSync } from 'node:fs';
import { completeDeposit, completeFile, openDeposit, partUrls, type OpenDepositInput } from '../../src/api/deposits';
import { memoryDeps, type MemoryDeps } from '../../src/api/memory';
import { PART_SIZE, type Config, type Session } from '../../src/api/ports';
import type { Schedules } from '../../src/shared/schedules';
import { buildSchedules } from '../../src/tools/build-schedules';

export function sampleSchedules(version = 'sample-1'): Schedules {
  return buildSchedules(
    readFileSync('sample/series.csv', 'utf8'),
    readFileSync('sample/department_series.csv', 'utf8'),
    'Example College',
    version,
  );
}

export function newDeps(overrides: Partial<Config> = {}): MemoryDeps {
  return memoryDeps(sampleSchedules(), overrides);
}

export const staff: Session = {
  role: 'staff',
  name: 'Sam Sample',
  email: 'sam@example.edu',
  verified: false,
  department: 'Business Office',
};

export const manager: Session = {
  role: 'manager',
  name: 'Records Manager',
  email: 'records@example.edu',
  verified: true,
};

export function depositInput(overrides: Partial<OpenDepositInput> = {}): OpenDepositInput {
  return {
    department: 'Business Office',
    series: '220-01',
    year: 2025,
    yearKind: 'records',
    title: 'Paid invoices, July to June',
    files: [
      { name: 'invoices.pdf', size: 1000 },
      { name: 'payments.xlsx', size: 2000 },
    ],
    ...overrides,
  };
}

export const SHA = 'a'.repeat(64);

/** Sends every part of one file through the in-memory store and marks the file complete. */
export async function sendFile(deps: MemoryDeps, who: Session, depositId: string, fileId: string, size: number) {
  const count = Math.max(1, Math.ceil(size / PART_SIZE));
  const numbers = Array.from({ length: count }, (_, i) => i + 1);
  const checksums = Object.fromEntries(numbers.map((n) => [n, `sum-${fileId}-${n}`]));
  const parts = [];
  for (let i = 0; i < numbers.length; i += 10) {
    const batch = numbers.slice(i, i + 10);
    const urls = await partUrls(deps, who, depositId, fileId, batch, checksums);
    for (const n of batch) {
      const uploadId = new URL(urls[n]!).searchParams.get('upload')!;
      const partSize = n === count ? size - PART_SIZE * (count - 1) : PART_SIZE;
      parts.push({ n, etag: deps.store.receivePart(uploadId, n, partSize, checksums[n]!), checksum: checksums[n]! });
    }
  }
  await completeFile(deps, who, depositId, fileId, parts, SHA);
}

/** Opens a deposit, sends all its files and completes it. */
export async function makeDeposit(deps: MemoryDeps, who: Session = staff, overrides: Partial<OpenDepositInput> = {}) {
  const input = depositInput(overrides);
  const opened = await openDeposit(deps, who, input);
  for (const [i, file] of opened.files.entries()) {
    await sendFile(deps, who, opened.depositId, file.fileId, input.files[i]!.size);
  }
  await completeDeposit(deps, who, opened.depositId);
  return opened;
}
