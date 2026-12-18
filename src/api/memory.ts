// In-memory versions of the four ports, for tests and for the local development server.
// The object store is deliberately as strict as the real one about checksums and about
// reading archived objects, so a mistake shows up here first.

import type { Clock, Config, Deps, Index, IndexItem, MailCheck, Mailer, MailState, ObjectStore, Part } from './ports';
import type { Schedules } from '../shared/schedules';

interface Upload {
  key: string;
  storageClass: string;
  parts: Map<number, { etag: string; checksum: string; size: number }>;
  expected: Map<number, string>;
}

export interface StoredObject {
  storageClass: 'STANDARD' | 'DEEP_ARCHIVE';
  body?: string;
  size: number;
  restored: boolean;
  restoring: boolean;
}

export class MemoryStore implements ObjectStore {
  readonly objects = new Map<string, StoredObject>();
  readonly uploads = new Map<string, Upload>();
  /** Every call made, in order, for tests to look at. */
  readonly calls: { op: string; key: string; [extra: string]: unknown }[] = [];
  private nextUpload = 1;

  constructor(public urlBase = 'memory://store') {}

  async startUpload(key: string, storageClass: 'DEEP_ARCHIVE'): Promise<string> {
    this.calls.push({ op: 'startUpload', key, storageClass });
    const uploadId = `upload-${this.nextUpload++}`;
    this.uploads.set(uploadId, { key, storageClass, parts: new Map(), expected: new Map() });
    return uploadId;
  }

  async partUrls(
    key: string,
    uploadId: string,
    partNumbers: number[],
    checksums: Record<number, string> = {},
  ): Promise<Record<number, string>> {
    this.calls.push({ op: 'partUrls', key, uploadId, partNumbers });
    const upload = this.upload(key, uploadId);
    const urls: Record<number, string> = {};
    for (const n of partNumbers) {
      const checksum = checksums[n];
      if (!checksum) throw new Error(`Part ${n} has no checksum.`);
      upload.expected.set(n, checksum);
      urls[n] = `${this.urlBase}/part?upload=${encodeURIComponent(uploadId)}&n=${n}`;
    }
    return urls;
  }

  /** Stands in for the browser sending a part to its address. Returns the part's tag. */
  receivePart(uploadId: string, n: number, size: number, checksum: string): string {
    const upload = this.uploads.get(uploadId);
    if (!upload) throw new Error('No such upload.');
    if (upload.expected.get(n) !== checksum) throw new Error(`Part ${n} does not match its checksum.`);
    const etag = `"etag-${uploadId}-${n}"`;
    upload.parts.set(n, { etag, checksum, size });
    return etag;
  }

  async finishUpload(key: string, uploadId: string, parts: Part[]): Promise<void> {
    this.calls.push({ op: 'finishUpload', key, uploadId, parts });
    const upload = this.upload(key, uploadId);
    let size = 0;
    parts.forEach((part, i) => {
      const got = upload.parts.get(part.n);
      if (part.n !== i + 1 || !got || got.etag !== part.etag || got.checksum !== part.checksum) {
        throw new Error(`Part ${part.n} was not received as described.`);
      }
      size += got.size;
    });
    if (parts.length === 0) throw new Error('An upload needs at least one part.');
    this.objects.set(key, { storageClass: 'DEEP_ARCHIVE', size, restored: false, restoring: false });
    this.uploads.delete(uploadId);
  }

  async abortUpload(key: string, uploadId: string): Promise<void> {
    this.calls.push({ op: 'abortUpload', key, uploadId });
    this.uploads.delete(uploadId);
  }

  async putText(key: string, body: string): Promise<void> {
    this.calls.push({ op: 'putText', key });
    this.objects.set(key, { storageClass: 'STANDARD', body, size: body.length, restored: false, restoring: false });
  }

  async getText(key: string): Promise<string | null> {
    this.calls.push({ op: 'getText', key });
    const object = this.objects.get(key);
    if (!object) return null;
    if (object.storageClass !== 'STANDARD') throw new Error('An archived object cannot be read.');
    return object.body ?? '';
  }

  async requestRestore(key: string, tier: 'Bulk' | 'Standard', days: number): Promise<'started' | 'available'> {
    this.calls.push({ op: 'requestRestore', key, tier, days });
    const object = this.objects.get(key);
    if (!object) throw new Error('No such object.');
    if (object.restored) return 'available';
    object.restoring = true;
    return 'started';
  }

  /** Stands in for the store finishing a restore. */
  finishRestore(key: string): void {
    const object = this.objects.get(key);
    if (object) {
      object.restoring = false;
      object.restored = true;
    }
  }

  async downloadUrl(key: string, seconds: number): Promise<string> {
    this.calls.push({ op: 'downloadUrl', key, seconds });
    return `${this.urlBase}/download?key=${encodeURIComponent(key)}&seconds=${seconds}`;
  }

  async exists(key: string): Promise<boolean> {
    this.calls.push({ op: 'exists', key });
    return this.objects.has(key);
  }

  private upload(key: string, uploadId: string): Upload {
    const upload = this.uploads.get(uploadId);
    if (!upload || upload.key !== key) throw new Error('No such upload.');
    return upload;
  }
}

export class MemoryIndex implements Index {
  readonly items = new Map<string, IndexItem>();

  private static key(pk: string, sk: string): string {
    return `${pk}\u0000${sk}`;
  }

  async put(item: IndexItem): Promise<void> {
    this.items.set(MemoryIndex.key(item.pk, item.sk), structuredClone(item));
  }

  async get(pk: string, sk: string): Promise<IndexItem | null> {
    const item = this.items.get(MemoryIndex.key(pk, sk));
    return item ? structuredClone(item) : null;
  }

  async query(pk: string, skPrefix = ''): Promise<IndexItem[]> {
    return this.sorted((i) => i.pk === pk && i.sk.startsWith(skPrefix));
  }

  async scan(kind: IndexItem['kind']): Promise<IndexItem[]> {
    return this.sorted((i) => i.kind === kind);
  }

  async putIfAbsent(item: IndexItem): Promise<boolean> {
    const key = MemoryIndex.key(item.pk, item.sk);
    if (this.items.has(key)) return false;
    this.items.set(key, structuredClone(item));
    return true;
  }

  async reserve(pk: string, sk: string, count: number): Promise<number> {
    if (!Number.isInteger(count) || count < 1) throw new Error('Reserve at least one number.');
    // No await between reading and writing, so two callers can never see the same total.
    const key = MemoryIndex.key(pk, sk);
    const total = Number(this.items.get(key)?.last ?? 0) + count;
    this.items.set(key, { pk, sk, kind: 'counter', last: total });
    return total;
  }

  private sorted(keep: (item: IndexItem) => boolean): IndexItem[] {
    return [...this.items.values()]
      .filter(keep)
      .sort((a, b) => (a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : a.pk < b.pk ? -1 : a.pk > b.pk ? 1 : 0))
      .map((i) => structuredClone(i));
  }
}

export class MemoryMailer implements Mailer {
  readonly sent: { to: string[]; subject: string; text: string }[] = [];
  /** Addresses the email service refuses: a message to any of them fails as a whole, as SES does. */
  readonly refuses = new Set<string>();

  async send(to: string[], subject: string, text: string): Promise<void> {
    const refused = to.find((address) => this.refuses.has(address.toLowerCase()));
    if (refused) throw new Error(`Email address is not verified: ${refused}`);
    this.sent.push({ to: [...to], subject, text });
  }
}

/** The email service's confirmation rules, kept in memory. Out of the sandbox unless told otherwise. */
export class MemoryMailCheck implements MailCheck {
  sandbox: boolean | null = false;
  /** Addresses, and whole domains, that have confirmed. */
  readonly confirmed = new Set<string>();
  /** Every confirmation link asked for, in order. */
  readonly asked: { address: string; again: boolean }[] = [];
  /** Addresses whose state cannot be read. */
  readonly unreadable = new Set<string>();

  async sandboxed(): Promise<boolean | null> {
    return this.sandbox;
  }

  async state(address: string): Promise<MailState> {
    if (this.unreadable.has(address)) throw new Error('Could not read the address.');
    return this.confirmed.has(address) || this.confirmed.has(address.split('@')[1] ?? '') ? 'can-receive' : 'waiting';
  }

  async askToConfirm(address: string, again: boolean): Promise<void> {
    this.asked.push({ address, again });
  }
}

/** A clock that only moves when told to, with a predictable "random" suffix. */
export class FixedClock implements Clock {
  private counter = 0;

  constructor(public time: Date = new Date('2026-12-11T15:30:00Z')) {}

  now(): Date {
    return new Date(this.time);
  }

  random(): string {
    return (this.counter++).toString(36).padStart(4, '0');
  }

  advance(ms: number): void {
    this.time = new Date(this.time.getTime() + ms);
  }
}

export const GB = 1024 ** 3;

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    college: 'Example College',
    fiscalYearStartMonth: 7,
    timeZone: 'America/New_York',
    signInMode: 'passcode',
    managerEmails: ['records@example.edu'],
    managerRecovery: [],
    earliestYearFloor: 10,
    maxFileBytes: 5 * GB,
    maxDepositBytes: 20 * GB,
    maxFiles: 500,
    maxRetrievalFiles: 2000,
    maxRetrievalBytes: 200 * GB,
    allowedEmailDomain: 'example.edu',
    depositorEmails: [],
    selfRegistration: false,
    maxRegistrationsPerDay: 50,
    signingSecret: 'not-a-real-secret-for-local-use-only',
    siteUrl: 'https://archive.example.edu',
    ...overrides,
  };
}

export interface MemoryDeps extends Deps {
  store: MemoryStore;
  index: MemoryIndex;
  mailer: MemoryMailer;
  mailCheck: MemoryMailCheck;
  clock: FixedClock;
}

export function memoryDeps(schedules: Schedules | (() => Promise<Schedules>), overrides: Partial<Config> = {}): MemoryDeps {
  return {
    store: new MemoryStore(),
    index: new MemoryIndex(),
    mailer: new MemoryMailer(),
    mailCheck: new MemoryMailCheck(),
    clock: new FixedClock(),
    config: testConfig(overrides),
    schedules: typeof schedules === 'function' ? schedules : async () => schedules,
  };
}
