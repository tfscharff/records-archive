import { createSign, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { configFromEnv, toApiEvent, verifyIdToken } from '../../src/api/lambda';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'key-1', alg: 'RS256', use: 'sig' };
const ISSUER = 'https://sign-in.example/pool-1';
const NOW = new Date('2026-12-11T15:30:00Z');
const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

function tokenWith(claims: Record<string, unknown>, header: Record<string, unknown> = {}, key = privateKey): string {
  const head = b64({ alg: 'RS256', kid: 'key-1', typ: 'JWT', ...header });
  const payload = b64({
    iss: ISSUER,
    aud: 'client-1',
    token_use: 'id',
    exp: seconds(NOW) + 3600,
    email: 'sam@example.edu',
    ...claims,
  });
  const signature = createSign('RSA-SHA256').update(`${head}.${payload}`).sign(key).toString('base64url');
  return `${head}.${payload}.${signature}`;
}

const options = { issuer: ISSUER, clientId: 'client-1', now: NOW, keys: async () => [jwk] };

describe('verifyIdToken', () => {
  it('gives the claims of a token the college sign-in issued for this tool', async () => {
    expect(await verifyIdToken(tokenWith({}), options)).toMatchObject({ email: 'sam@example.edu', aud: 'client-1' });
  });

  it.each<[string, string]>([
    ['made for another client', tokenWith({ aud: 'client-2' })],
    ['from another issuer', tokenWith({ iss: 'https://elsewhere.example/pool-1' })],
    ['that has run out', tokenWith({ exp: seconds(NOW) - 1 })],
    ['with no expiry', tokenWith({ exp: undefined })],
    ['that is an access token', tokenWith({ token_use: 'access' })],
    ['signed with another key', tokenWith({}, {}, other.privateKey)],
    ['naming a key we do not have', tokenWith({}, { kid: 'key-2' })],
    ['claiming no signature', `${b64({ alg: 'none', kid: 'key-1' })}.${b64({ iss: ISSUER, aud: 'client-1', token_use: 'id', exp: seconds(NOW) + 60 })}.`],
    ['signed with a shared secret', tokenWith({}, { alg: 'HS256' })],
    ['that is not a token', 'not.a.token'],
    ['that is empty', ''],
  ])('refuses a token %s', async (_name, token) => {
    expect(await verifyIdToken(token, options)).toBeNull();
  });

  it('refuses a token whose payload was changed after signing', async () => {
    const [head, , signature] = tokenWith({}).split('.');
    const forged = b64({ iss: ISSUER, aud: 'client-1', token_use: 'id', exp: seconds(NOW) + 60, email: 'records@example.edu' });
    expect(await verifyIdToken(`${head}.${forged}.${signature}`, options)).toBeNull();
  });

  it('refuses everything when the keys cannot be fetched', async () => {
    const broken = { ...options, keys: async () => Promise.reject(new Error('offline')) };
    expect(await verifyIdToken(tokenWith({}), broken)).toBeNull();
  });
});

describe('configFromEnv', () => {
  const env = {
    COLLEGE_NAME: 'Example College',
    FISCAL_YEAR_START_MONTH: '7',
    TIME_ZONE: 'America/Chicago',
    SIGN_IN_MODE: 'college',
    MANAGER_EMAILS: ' records@example.edu, Second@example.edu ,',
    EARLIEST_YEAR_FLOOR: '10',
    MAX_FILE_GB: '5',
    MAX_DEPOSIT_GB: '20',
    MAX_FILES: '500',
    ALLOWED_EMAIL_DOMAIN: 'example.edu',
    DEPOSITOR_EMAILS: '',
    SIGNING_SECRET: 'x'.repeat(64),
    SITE_URL: 'https://archive.example.edu',
    SIGN_IN_DOMAIN: 'sign-in.example',
    USER_POOL_CLIENT_ID: 'client-1',
  };

  it('reads the install settings', () => {
    expect(configFromEnv(env)).toEqual({
      college: 'Example College',
      fiscalYearStartMonth: 7,
      timeZone: 'America/Chicago',
      signInMode: 'college',
      managerEmails: ['records@example.edu', 'second@example.edu'],
      managerRecovery: [],
      earliestYearFloor: 10,
      maxFileBytes: 5 * 1024 ** 3,
      maxDepositBytes: 20 * 1024 ** 3,
      maxFiles: 500,
      maxRetrievalFiles: 2000,
      maxRetrievalBytes: 200 * 1024 ** 3,
      allowedEmailDomain: 'example.edu',
      depositorEmails: [],
      selfRegistration: false,
      maxRegistrationsPerDay: 50,
      signingSecret: 'x'.repeat(64),
      siteUrl: 'https://archive.example.edu',
      signIn: { domain: 'sign-in.example', clientId: 'client-1' },
    });
  });

  it('refuses to start with a setting that makes no sense', () => {
    expect(() => configFromEnv({ ...env, SIGNING_SECRET: 'short' })).toThrow(/SIGNING_SECRET/);
    expect(() => configFromEnv({ ...env, FISCAL_YEAR_START_MONTH: '13' })).toThrow(/FISCAL_YEAR_START_MONTH/);
    expect(() => configFromEnv({ ...env, SIGN_IN_MODE: 'open' })).toThrow(/SIGN_IN_MODE/);
    expect(() => configFromEnv({ ...env, MANAGER_EMAILS: '' })).toThrow(/MANAGER_EMAILS/);
    expect(() => configFromEnv({ ...env, ALLOWED_EMAIL_DOMAIN: '' })).toThrow(/ALLOWED_EMAIL_DOMAIN/);
    expect(() => configFromEnv({ ...env, TIME_ZONE: 'Eastern' })).toThrow(/TIME_ZONE/);
  });

  it('reads the retrieval limits, with defaults for an install made before them', () => {
    const config = configFromEnv({ ...env, MAX_RETRIEVAL_FILES: '300', MAX_RETRIEVAL_GB: '50' });
    expect(config.maxRetrievalFiles).toBe(300);
    expect(config.maxRetrievalBytes).toBe(50 * 1024 ** 3);
    expect(configFromEnv({ ...env, MAX_RETRIEVAL_FILES: ' ' }).maxRetrievalFiles).toBe(2000);
    expect(() => configFromEnv({ ...env, MAX_RETRIEVAL_FILES: '0' })).toThrow(/MAX_RETRIEVAL_FILES/);
    expect(() => configFromEnv({ ...env, MAX_RETRIEVAL_GB: 'lots' })).toThrow(/MAX_RETRIEVAL_GB/);
  });

  it('turns self-registration on only in passcode mode with a college email domain', () => {
    const passcode = { ...env, SIGN_IN_MODE: 'passcode', SIGN_IN_DOMAIN: '', USER_POOL_CLIENT_ID: '' };
    expect(configFromEnv({ ...passcode, SELF_REGISTRATION: ' On ' }).selfRegistration).toBe(true);
    // An install made before the setting, or with it off, has it off.
    expect(configFromEnv(passcode).selfRegistration).toBe(false);
    expect(configFromEnv({ ...passcode, SELF_REGISTRATION: 'off' }).selfRegistration).toBe(false);
    expect(() => configFromEnv({ ...env, SELF_REGISTRATION: 'on' })).toThrow(/SELF_REGISTRATION/);
    expect(() => configFromEnv({ ...passcode, SELF_REGISTRATION: 'on', ALLOWED_EMAIL_DOMAIN: '' })).toThrow(/ALLOWED_EMAIL_DOMAIN/);
  });

  it('reads the limit on registrations in a day, with a default for an install made before it', () => {
    expect(configFromEnv({ ...env, MAX_REGISTRATIONS_PER_DAY: '20' }).maxRegistrationsPerDay).toBe(20);
    expect(configFromEnv({ ...env, MAX_REGISTRATIONS_PER_DAY: '' }).maxRegistrationsPerDay).toBe(50);
    expect(() => configFromEnv({ ...env, MAX_REGISTRATIONS_PER_DAY: '0' })).toThrow(/MAX_REGISTRATIONS_PER_DAY/);
    // Never more than the email service sends in a day while it is in its sandbox.
    expect(() => configFromEnv({ ...env, MAX_REGISTRATIONS_PER_DAY: '500' })).toThrow(/MAX_REGISTRATIONS_PER_DAY/);
  });

  it('takes the eastern United States as the time zone when none is given', () => {
    expect(configFromEnv({ ...env, TIME_ZONE: undefined }).timeZone).toBe('America/New_York');
    expect(configFromEnv({ ...env, TIME_ZONE: ' ' }).timeZone).toBe('America/New_York');
  });

  it('needs no domain or sign-in details in passcode mode', () => {
    const config = configFromEnv({ ...env, SIGN_IN_MODE: 'passcode', ALLOWED_EMAIL_DOMAIN: '', SIGN_IN_DOMAIN: '', USER_POOL_CLIENT_ID: '' });
    expect(config.signInMode).toBe('passcode');
    expect(config.signIn).toBeUndefined();
  });
});

describe('toApiEvent', () => {
  it('turns a gateway request into the shape the routes read', () => {
    const event = toApiEvent({
      rawPath: '/api/deposits/summary',
      rawQueryString: 'department=Business%20Office',
      queryStringParameters: { department: 'Business Office' },
      headers: { Authorization: 'Bearer abc', 'Content-Type': 'application/json' },
      requestContext: { http: { method: 'POST' } },
      body: Buffer.from('{"a":1}').toString('base64'),
      isBase64Encoded: true,
    });
    expect(event).toEqual({
      method: 'POST',
      path: '/api/deposits/summary',
      headers: { authorization: 'Bearer abc', 'content-type': 'application/json' },
      query: { department: 'Business Office' },
      body: '{"a":1}',
    });
  });

  it('copes with a request that has no body, query or headers', () => {
    expect(toApiEvent({ rawPath: '/api/config', requestContext: { http: { method: 'GET' } } })).toEqual({
      method: 'GET',
      path: '/api/config',
      headers: {},
      query: {},
      body: null,
    });
  });
});
