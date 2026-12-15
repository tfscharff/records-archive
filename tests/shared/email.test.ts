import { describe, expect, it } from 'vitest';
import { cleanDomain, inDomain } from '../../src/shared/email';

describe('inDomain', () => {
  it('takes an address in exactly the domain, in any capitals, with spaces round it', () => {
    expect(inDomain('sam@example.edu', 'example.edu')).toBe(true);
    expect(inDomain(' Sam@Example.EDU ', 'example.edu')).toBe(true);
    expect(inDomain('sam@example.edu', '@Example.edu ')).toBe(true);
  });

  it('refuses other domains, subdomains, longer names and "@" tricks', () => {
    for (const address of [
      'sam@elsewhere.example',
      'sam@not-example.edu',
      'sam@sub.example.edu',
      'sam@example.edu.evil.example',
      'sam@evil.example@example.edu',
      'sam@example.edu@evil.example',
      '@example.edu',
      'example.edu',
      'sam example@example.edu',
      'sam@example.edu.',
      '',
    ]) {
      expect(inDomain(address, 'example.edu'), address).toBe(false);
    }
  });

  it('takes nothing when no domain is given', () => {
    expect(inDomain('sam@example.edu', '')).toBe(false);
    expect(cleanDomain(undefined)).toBe('');
  });
});
