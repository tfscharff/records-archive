// Sends one file to storage in parts, straight from the browser.
//
// The file is read twice, ten parts at a time: once to work out checksums (the SHA-256 of
// the whole file, and one for each part so the store can refuse a damaged part), and once
// to send. Only the parts being sent are held in memory.

import { createSHA256 } from 'hash-wasm';

export interface UploadedPart {
  n: number;
  etag: string;
  checksum: string;
}

export interface UploadOptions {
  partSize: number;
  /** Asks the service for addresses for these parts, given each part's SHA-256 (base64). */
  getUrls: (n: number[], checksums: Record<number, string>) => Promise<Record<number, string>>;
  /** Sends one part to its address and returns the tag the store answers with. */
  put: (url: string, body: Blob, checksum: string) => Promise<string>;
  /** Called with the number of bytes sent so far. */
  onProgress: (sent: number) => void;
  /** How many more times a failed part is tried after its first try. */
  retries: number;
  /** Wait before the first retry, doubled each time. Default 1 second. */
  backoffMs?: number;
}

const URLS_AT_A_TIME = 10;
const IN_FLIGHT = 3;

function base64(buffer: ArrayBuffer): string {
  const view = new Uint8Array(buffer);
  let text = '';
  for (let i = 0; i < view.length; i += 0x8000) {
    text += String.fromCharCode(...view.subarray(i, i + 0x8000));
  }
  return btoa(text);
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function uploadFile(
  file: Blob,
  opts: UploadOptions,
): Promise<{ parts: UploadedPart[]; sha256: string }> {
  const count = Math.max(1, Math.ceil(file.size / opts.partSize));
  const slice = (n: number) => file.slice((n - 1) * opts.partSize, Math.min(n * opts.partSize, file.size));
  const whole = await createSHA256();
  whole.init();

  const parts: UploadedPart[] = [];
  let sent = 0;

  const sendPart = async (n: number, url: string, checksum: string): Promise<void> => {
    const body = slice(n);
    for (let attempt = 0; ; attempt++) {
      try {
        const etag = await opts.put(url, body, checksum);
        parts[n - 1] = { n, etag, checksum };
        sent += body.size;
        opts.onProgress(sent);
        return;
      } catch (error) {
        if (attempt >= opts.retries) throw error;
        await wait((opts.backoffMs ?? 1000) * 2 ** attempt);
      }
    }
  };

  for (let first = 1; first <= count; first += URLS_AT_A_TIME) {
    const numbers: number[] = [];
    for (let n = first; n < first + URLS_AT_A_TIME && n <= count; n++) numbers.push(n);

    // First reading: checksums. Parts are hashed in order so the whole-file hash is right.
    const checksums: Record<number, string> = {};
    for (const n of numbers) {
      const buffer = await slice(n).arrayBuffer();
      whole.update(new Uint8Array(buffer));
      checksums[n] = base64(await crypto.subtle.digest('SHA-256', buffer));
    }
    const urls = await opts.getUrls(numbers, checksums);

    // Second reading: sending, a few parts at a time.
    let next = 0;
    let failed: unknown = null;
    const runners = Array.from({ length: Math.min(IN_FLIGHT, numbers.length) }, async () => {
      while (next < numbers.length && failed === null) {
        const n = numbers[next++]!;
        const url = urls[n];
        try {
          if (!url) throw new Error(`No address was given for part ${n}.`);
          await sendPart(n, url, checksums[n]!);
        } catch (error) {
          failed ??= error;
        }
      }
    });
    await Promise.all(runners);
    if (failed !== null) throw failed;
  }

  return { parts, sha256: whole.digest('hex') };
}
