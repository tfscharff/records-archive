import { randomInt } from 'node:crypto';
import type { Clock } from './ports';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** The real time, and four characters from the system's secure random source. */
export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }

  random(): string {
    let out = '';
    for (let i = 0; i < 4; i++) out += ALPHABET[randomInt(ALPHABET.length)];
    return out;
  }
}
