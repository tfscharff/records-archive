// A local server for development and for the accessibility check. It serves the built
// page and runs the service against the in-memory stand-ins, loaded with the made-up
// sample college. Nothing here talks to AWS, and nothing is kept when it stops.

import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { basename, extname, join } from 'node:path';
import { loadSchedules, currentSchedules, placeHold, setDispositionDate, voidDeposit } from '../api/admin';
import { setPasscode } from '../api/auth';
import { SystemClock } from '../api/clock';
import { completeDeposit, completeFile, openDeposit, partUrls, type DepositItem, type FileItem, type OpenDepositInput, type OpenDepositResult } from '../api/deposits';
import { handler } from '../api/http';
import { MemoryIndex, MemoryMailCheck, MemoryMailer, MemoryStore, testConfig } from '../api/memory';
import { register, registrationOpen, setDepositor } from '../api/people';
import type { Config, Deps, Session } from '../api/ports';
import { onRestoreCompleted, parseJobKey, requestRetrieval, runRetrievalJob } from '../api/retrievals';
import { buildSchedules } from '../tools/build-schedules';

/** The page's content security policy. The install template sends the same one. */
export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; " +
  "connect-src 'self' https://*.amazonaws.com https://*.amazoncognito.com; " +
  "form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export const DEV_DEPARTMENT_PASSCODE = 'example-passcode';
export const DEV_MANAGER_PASSCODE = 'example-manager-passcode';
export const DEV_MANAGER_EMAIL = 'records@example.edu';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.map': 'application/json',
};

export interface DevDeps extends Deps {
  store: MemoryStore;
  index: MemoryIndex;
  mailer: MemoryMailer;
  mailCheck: MemoryMailCheck;
}

export interface DevServer {
  url: string;
  deps: DevDeps;
  /**
   * Stands in for the archive finishing restores: brings back up to `count` of the files it
   * has been asked for and not yet brought back (all of them when no count is given), and
   * reports each as the real archive would. Returns how many it brought back.
   */
  bringBack(count?: number): Promise<number>;
  close(): Promise<void>;
}

async function body(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

const manager: Session = { role: 'manager', name: 'Records manager', email: DEV_MANAGER_EMAIL, verified: true };

/**
 * The email service as if still in its sandbox, so the records manager page shows which
 * addresses can be sent email. The made-up manager has confirmed; anyone added, or who
 * registers, has not, until the link is sent again (from the records manager page, or by
 * registering a second time), which here counts as confirming.
 */
function devMailCheck(): MemoryMailCheck {
  const check = new MemoryMailCheck();
  check.sandbox = true;
  check.confirmed.add(DEV_MANAGER_EMAIL);
  const ask = check.askToConfirm.bind(check);
  check.askToConfirm = async (address, again) => {
    await ask(address, again);
    if (again) check.confirmed.add(address);
  };
  return check;
}

/** Makes a complete deposit the way the page would, through the in-memory store. */
async function seedDeposit(deps: DevDeps, who: Session, input: OpenDepositInput): Promise<OpenDepositResult> {
  const opened = await openDeposit(deps, who, input);
  for (const [i, file] of opened.files.entries()) {
    const size = input.files[i]!.size;
    const count = Math.max(1, Math.ceil(size / opened.partSize));
    const parts = [];
    for (let n = 1; n <= count; n++) {
      const checksum = `seed-${i}-${n}`;
      const urls = await partUrls(deps, who, opened.depositId, file.fileId, [n], { [n]: checksum });
      const uploadId = new URL(urls[n]!).searchParams.get('upload')!;
      const bytes = n === count ? size - opened.partSize * (count - 1) : opened.partSize;
      parts.push({ n, etag: deps.store.receivePart(uploadId, n, bytes, checksum), checksum });
    }
    await completeFile(deps, who, opened.depositId, file.fileId, parts, 'ab'.repeat(32));
  }
  await completeDeposit(deps, who, opened.depositId);
  return opened;
}

/**
 * Writes a complete deposit the way the archive stored them before record numbers: one
 * shared code for the deposit, no number for each file, files under `<code>/<id>/files/`.
 * For tests and the local server; nothing makes deposits like this any more.
 */
export async function putOldSchemeDeposit(
  deps: Pick<DevDeps, 'index' | 'store'>,
  options: { depositId?: string; department?: string; at?: string } = {},
): Promise<{ depositId: string; code: string; keys: string[] }> {
  const depositId = options.depositId ?? '20261211T143000Z-old1';
  const code = 'rec-100-06-fy2018';
  const at = options.at ?? '2026-12-11T14:30:00.000Z';
  const pk = `deposit#${depositId}`;
  const files = [
    { name: 'minutes 2018.pdf', size: 420_000 },
    { name: 'agenda 2018.pdf', size: 88_000 },
  ];
  const keys = files.map((f) => `${code}/${depositId}/files/${f.name}`);
  const deposit: DepositItem = {
    pk,
    sk: 'deposit',
    kind: 'deposit',
    depositId,
    code,
    status: 'complete',
    department: options.department ?? 'Business Office',
    division: 'Finance',
    liaisonEmail: 'liaison.business@example.edu',
    series: '100-06',
    seriesName: 'Committee Minutes',
    functionNumber: '100',
    functionName: 'Governance',
    officialHolder: 'Business Office',
    authorityEvent: '',
    fiscalYear: 2018,
    yearKind: 'records',
    eventYear: null,
    title: 'Committee minutes, sent before record numbers',
    dateFrom: null,
    dateTo: null,
    note: '',
    uploader: { name: 'Sam Sample', email: 'sam@example.edu', verified: false },
    openedAt: at,
    completedAt: at,
    mailedAt: at,
    fileCount: files.length,
    totalBytes: files.reduce((sum, f) => sum + f.size, 0),
    disposition: 'Destroy securely',
    dispositionDate: '2025-06-30',
    retention: { active: 'Current FY + 1', inactive: '5 FY', total: '7 FY' },
    rules: {
      active: { kind: 'current_fy_plus', years: 1 },
      inactive: { kind: 'fy_count', years: 5 },
      total: { kind: 'fy_count', years: 7 },
    },
    schedulesVersion: 'before-record-numbers',
  };
  await deps.index.put(deposit);
  for (const [i, f] of files.entries()) {
    const fileId = `f${String(i + 1).padStart(3, '0')}`;
    const item: FileItem = { pk, sk: `file#${fileId}`, kind: 'file', fileId, name: f.name, size: f.size, key: keys[i]!, uploadId: `old-${i}`, status: 'complete', sha256: 'cd'.repeat(32) };
    await deps.index.put(item);
    deps.store.objects.set(keys[i]!, { storageClass: 'DEEP_ARCHIVE', size: f.size, restored: false, restoring: false });
  }
  const manifest = { manifestVersion: 1, recordCode: code, depositId, files: files.map((f) => ({ ...f, sha256: 'cd'.repeat(32) })) };
  deps.store.objects.set(`${code}/${depositId}/manifest.json`, {
    storageClass: 'STANDARD',
    body: JSON.stringify(manifest),
    size: 0,
    restored: false,
    restoring: false,
  });
  return { depositId, code, keys };
}

async function seed(deps: DevDeps): Promise<void> {
  const sample = buildSchedules(
    readFileSync('sample/series.csv', 'utf8'),
    readFileSync('sample/department_series.csv', 'utf8'),
    'Example College',
    'sample',
  );
  await loadSchedules(deps, manager, JSON.stringify(sample));
  for (const department of sample.departments) await setPasscode(deps, manager, department.name, DEV_DEPARTMENT_PASSCODE);
  await setPasscode(deps, manager, 'manager', DEV_MANAGER_PASSCODE);

  const sam: Session = { role: 'staff', name: 'Sam Sample', email: 'sam@example.edu', verified: false, department: 'Business Office' };
  const year = new Date().getUTCFullYear();
  const old = await seedDeposit(deps, sam, {
    department: 'Business Office',
    series: '220-01',
    year: year - 9,
    yearKind: 'records',
    title: 'Paid invoices, A to M',
    files: [
      { name: 'invoices-a-to-m.zip', size: 48_000_000 },
      { name: 'index of invoices.xlsx', size: 91_000 },
    ],
  });
  await seedDeposit(deps, sam, {
    department: 'Business Office',
    series: '220-01',
    year: year - 2,
    yearKind: 'records',
    title: 'Paid invoices, whole year',
    note: 'Scanned from paper in the spring.',
    files: [{ name: 'invoices.zip', size: 310_000_000 }],
  });
  const undated = await seedDeposit(deps, { ...sam, name: 'Dana Demo', email: 'dana@example.edu', department: "Dean's Office" }, {
    department: "Dean's Office",
    series: '110-03',
    year: year - 3,
    yearKind: 'event',
    title: 'Routine letters, closed files',
    files: [{ name: 'letters.pdf', size: 2_400_000 }],
  });
  await setDispositionDate(deps, manager, undated.depositId, `${year + 2}-06-30`);
  const mistake = await seedDeposit(deps, sam, {
    department: 'Business Office',
    series: '220-01',
    year: year - 4,
    yearKind: 'records',
    title: 'Invoices sent to the wrong series',
    files: [{ name: 'misfiled.pdf', size: 12_000 }],
  });
  await voidDeposit(deps, manager, mistake.depositId, 'Sent to the wrong series');
  await placeHold(deps, manager, { series: '220-03' }, 'Example audit of grant spending');
  const index = old.files.find((f) => f.name === 'index of invoices.xlsx')!;
  await requestRetrieval(deps, manager, { recordNumber: index.recordNumber }, 'Bulk');
  const item = (await deps.index.get(`deposit#${old.depositId}`, `file#${index.fileId}`)) as FileItem;
  deps.store.finishRestore(item.key);
  await onRestoreCompleted(deps, item.key);
  await putOldSchemeDeposit(deps);
  if (registrationOpen(deps)) {
    // Three people who registered themselves: one with a role, one confirmed and waiting
    // for a role, one who has not opened the link yet.
    deps.mailCheck.confirmed.add('sam@example.edu').add('dana@example.edu');
    await register(deps, 'Sam Sample', 'sam@example.edu');
    await setDepositor(deps, manager, 'sam@example.edu', ['Business Office']);
    await register(deps, 'Dana Demo', 'dana@example.edu');
    await register(deps, 'Pat Pending', 'pat@example.edu');
  }
  deps.mailer.sent.length = 0;
}

export async function startDevServer(
  options: {
    port?: number;
    webRoot?: string;
    config?: Partial<Config>;
    /** When set, each file asked for comes back by itself after this long, one every half second after the first. */
    restoreAfterMs?: number;
  } = {},
): Promise<DevServer> {
  const webRoot = options.webRoot ?? 'dist/web';
  const deps: DevDeps = {
    store: new MemoryStore(),
    index: new MemoryIndex(),
    mailer: new MemoryMailer(),
    mailCheck: devMailCheck(),
    clock: new SystemClock(),
    config: testConfig({ siteUrl: '', selfRegistration: true, ...options.config }),
    schedules: () => currentSchedules(deps),
  };

  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const headers: Record<string, string> = {
        'content-security-policy': CONTENT_SECURITY_POLICY,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      };
      try {
        if (url.pathname.startsWith('/api/')) {
          const lower: Record<string, string | undefined> = {};
          for (const [name, value] of Object.entries(request.headers)) lower[name.toLowerCase()] = Array.isArray(value) ? value[0] : value;
          const text = (await body(request)).toString('utf8');
          const result = await handler(
            {
              method: request.method ?? 'GET',
              path: url.pathname,
              headers: lower,
              query: Object.fromEntries(url.searchParams),
              body: text === '' ? null : text,
            },
            deps,
          );
          response.writeHead(result.status, { ...headers, ...result.headers });
          response.end(result.body);
          return;
        }
        if (url.pathname === '/__store/part' && request.method === 'PUT') {
          const bytes = await body(request);
          const etag = deps.store.receivePart(
            url.searchParams.get('upload') ?? '',
            Number(url.searchParams.get('n')),
            bytes.length,
            String(request.headers['x-amz-checksum-sha256'] ?? ''),
          );
          response.writeHead(200, { ...headers, etag });
          response.end();
          return;
        }
        if (url.pathname === '/__store/download') {
          const name = basename(url.searchParams.get('key') ?? 'file');
          response.writeHead(200, {
            ...headers,
            'content-type': 'text/plain; charset=utf-8',
            'content-disposition': `attachment; filename="${name.replace(/"/g, '')}.txt"`,
          });
          response.end(`This stands in for "${name}". The local server keeps no file contents.\n`);
          return;
        }
        // Static files: only plain names inside the built page folder.
        const name = url.pathname === '/' ? 'index.html' : basename(url.pathname);
        const type = TYPES[extname(name)];
        if (!type || request.method !== 'GET') throw new Error('not found');
        const file = await readFile(join(webRoot, name));
        response.writeHead(200, { ...headers, 'content-type': type, 'cache-control': 'no-store' });
        response.end(file);
      } catch (error) {
        const missing = error instanceof Error && (error.message === 'not found' || 'code' in error);
        response.writeHead(missing ? 404 : 400, { ...headers, 'content-type': 'text/plain; charset=utf-8' });
        response.end(missing ? 'Not found' : (error as Error).message);
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}`;
  deps.store.urlBase = `${url}/__store`;
  await seed(deps);

  // On a real install the bucket's "object created" event wakes the background function for
  // a job file. Here the job runs straight after its file is written.
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (ms: number, work: () => Promise<unknown>) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      work().catch((error: unknown) => console.error('Local background work failed', error));
    }, ms);
    timers.add(timer);
  };
  const putText = deps.store.putText.bind(deps.store);
  deps.store.putText = async (key, text) => {
    await putText(key, text);
    const job = parseJobKey(key);
    if (job) later(0, () => runRetrievalJob(deps, job.groupId, job.round, () => 60_000));
  };

  const bringBack = async (count = Infinity): Promise<number> => {
    let done = 0;
    for (const [key, object] of deps.store.objects) {
      if (done >= count) break;
      if (!object.restoring) continue;
      deps.store.finishRestore(key);
      await onRestoreCompleted(deps, key);
      done++;
    }
    return done;
  };
  if (options.restoreAfterMs !== undefined) {
    const wait = options.restoreAfterMs;
    const requestRestore = deps.store.requestRestore.bind(deps.store);
    let queued = 0;
    deps.store.requestRestore = async (key, tier, days) => {
      const state = await requestRestore(key, tier, days);
      if (state === 'started') {
        const at = wait + 500 * queued++;
        later(at, async () => {
          queued = Math.max(0, queued - 1);
          deps.store.finishRestore(key);
          await onRestoreCompleted(deps, key);
        });
      }
      return state;
    };
  }

  return {
    url,
    deps,
    bringBack,
    close: () =>
      new Promise<void>((resolve) => {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
