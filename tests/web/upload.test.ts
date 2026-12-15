import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { uploadFile, type UploadOptions } from '../../src/web/upload';

const MB = 1024 * 1024;

function bytes(length: number): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(length);
  for (let i = 0; i < length; i++) data[i] = (i * 31 + (i >> 8)) & 0xff;
  return data;
}

const sha256Hex = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const sha256Base64 = (data: Uint8Array) => createHash('sha256').update(data).digest('base64');

/** A stand-in for the service and the store that records what it was asked. */
function harness(overrides: Partial<UploadOptions> = {}) {
  const urlCalls: number[][] = [];
  const puts: { n: number; size: number; checksum: string }[] = [];
  const progress: number[] = [];
  let inFlight = 0;
  let mostInFlight = 0;
  const opts: UploadOptions = {
    partSize: 16 * MB,
    retries: 3,
    backoffMs: 0,
    getUrls: async (numbers, checksums) => {
      urlCalls.push(numbers);
      return Object.fromEntries(numbers.map((n) => [n, `https://store.example/part/${n}?sum=${encodeURIComponent(checksums[n]!)}`]));
    },
    put: async (url, body, checksum) => {
      inFlight++;
      mostInFlight = Math.max(mostInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      const n = Number(/part\/(\d+)/.exec(url)![1]);
      puts.push({ n, size: body.size, checksum });
      return `"etag-${n}"`;
    },
    onProgress: (sent) => progress.push(sent),
    ...overrides,
  };
  return { opts, urlCalls, puts, progress, mostInFlight: () => mostInFlight };
}

// Hashing 40 MB takes a few seconds on its own, and longer while other test files run beside
// it, so this test has more than the default 5 seconds.
const HASHING_MS = 30_000;

describe('uploadFile', () => {
  it('sends a 40 MB file as 3 parts and returns the tags in order with the right SHA-256', { timeout: HASHING_MS }, async () => {
    const data = bytes(40 * MB);
    const h = harness();
    const result = await uploadFile(new Blob([data]), h.opts);

    expect(result.parts.map((p) => p.n)).toEqual([1, 2, 3]);
    expect(result.parts.map((p) => p.etag)).toEqual(['"etag-1"', '"etag-2"', '"etag-3"']);
    expect(result.sha256).toBe(sha256Hex(data));
    expect(result.parts.map((p) => p.checksum)).toEqual([
      sha256Base64(data.subarray(0, 16 * MB)),
      sha256Base64(data.subarray(16 * MB, 32 * MB)),
      sha256Base64(data.subarray(32 * MB)),
    ]);
    expect(h.puts.map((p) => p.size).sort((a, b) => a - b)).toEqual([8 * MB, 16 * MB, 16 * MB]);
    expect(h.urlCalls).toEqual([[1, 2, 3]]);
    expect(h.progress.at(-1)).toBe(40 * MB);
    expect([...h.progress].sort((a, b) => a - b)).toEqual(h.progress);
  });

  it('asks for part addresses 10 at a time and keeps at most three parts in flight', async () => {
    const data = bytes(25 * 1024 + 7);
    const h = harness({ partSize: 1024 });
    const result = await uploadFile(new Blob([data]), h.opts);
    expect(h.urlCalls.map((c) => c.length)).toEqual([10, 10, 6]);
    expect(h.urlCalls[1]![0]).toBe(11);
    expect(result.parts).toHaveLength(26);
    expect(result.parts.map((p) => p.n)).toEqual(Array.from({ length: 26 }, (_, i) => i + 1));
    expect(result.sha256).toBe(sha256Hex(data));
    expect(h.mostInFlight()).toBeLessThanOrEqual(3);
    expect(h.mostInFlight()).toBeGreaterThan(1);
  });

  it('retries a part that fails twice, and the result is unchanged', async () => {
    const data = bytes(3000);
    const clean = await uploadFile(new Blob([data]), harness({ partSize: 1024 }).opts);

    const failures = new Map<number, number>();
    const h = harness({ partSize: 1024 });
    const put = h.opts.put;
    let attempts = 0;
    h.opts.put = async (url, body, checksum) => {
      const n = Number(/part\/(\d+)/.exec(url)![1]);
      if (n === 2) {
        attempts++;
        const seen = failures.get(n) ?? 0;
        failures.set(n, seen + 1);
        if (seen < 2) throw new Error('network dropped');
      }
      return put(url, body, checksum);
    };
    const result = await uploadFile(new Blob([data]), h.opts);
    expect(attempts).toBe(3);
    expect(result).toEqual(clean);
  });

  it('gives up on a part that always fails, after the first try and `retries` more', async () => {
    let attempts = 0;
    const h = harness({
      retries: 2,
      put: async () => {
        attempts++;
        throw new Error('network dropped');
      },
    });
    await expect(uploadFile(new Blob([bytes(500)]), h.opts)).rejects.toThrow(/network dropped/);
    expect(attempts).toBe(3);
  });

  it('stops starting new parts once one has failed for good', async () => {
    const started: number[] = [];
    const h = harness({
      partSize: 100,
      retries: 0,
      put: async (url) => {
        const n = Number(/part\/(\d+)/.exec(url)![1]);
        started.push(n);
        throw new Error('refused');
      },
    });
    await expect(uploadFile(new Blob([bytes(2000)]), h.opts)).rejects.toThrow(/refused/);
    expect(started.length).toBeLessThanOrEqual(3);
  });

  it('sends an empty file as one empty part', async () => {
    const h = harness();
    const result = await uploadFile(new Blob([]), h.opts);
    expect(result.parts).toHaveLength(1);
    expect(result.sha256).toBe(sha256Hex(new Uint8Array(0)));
  });
});
