// The two Lambda entry points: `api` behind the HTTP API, and `restoreCompleted` for the
// "Object Restore Completed" events the records bucket sends through EventBridge.

import { createPublicKey, createVerify, type JsonWebKey } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { currentSchedules } from './admin';
import { DynamoIndex, S3Store, SesMailCheck, SesMailer, newS3Client, resendConfirmation } from './aws';
import { SystemClock } from './clock';
import { handler, type ApiEvent } from './http';
import type { Config, Deps } from './ports';
import { onRestoreCompleted, parseJobKey, runRetrievalJob } from './retrievals';
import { isTimeZone } from '../shared/code';
import type { Schedules } from '../shared/schedules';

type Env = Record<string, string | undefined>;
const GB = 1024 ** 3;

const list = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);

/** Reads the install settings. Throws, naming the setting, if one makes no sense. */
export function configFromEnv(env: Env): Config {
  const whole = (name: string, least: number, most: number): number => {
    const n = Number(env[name]);
    if (!Number.isInteger(n) || n < least || n > most) throw new Error(`${name} must be a whole number from ${least} to ${most}.`);
    return n;
  };
  // Settings added after the first installs: an install deployed before them still starts.
  const wholeOr = (name: string, fallback: number, least: number, most: number): number =>
    (env[name] ?? '').trim() === '' ? fallback : whole(name, least, most);
  const signInMode = env.SIGN_IN_MODE;
  if (signInMode !== 'passcode' && signInMode !== 'college') throw new Error('SIGN_IN_MODE must be "passcode" or "college".');
  const managerEmails = list(env.MANAGER_EMAILS);
  if (managerEmails.length === 0) throw new Error('MANAGER_EMAILS must hold at least one address.');
  const signingSecret = env.SIGNING_SECRET ?? '';
  if (signingSecret.length < 32) throw new Error('SIGNING_SECRET must be at least 32 characters long.');
  const allowedEmailDomain = (env.ALLOWED_EMAIL_DOMAIN ?? '').trim().toLowerCase().replace(/^@/, '');
  if (signInMode === 'college' && !allowedEmailDomain) throw new Error('ALLOWED_EMAIL_DOMAIN is needed for college sign-in.');
  // Added after the first installs: an install deployed before it has it off.
  const selfRegistration = (env.SELF_REGISTRATION ?? '').trim().toLowerCase() === 'on';
  if (selfRegistration && signInMode !== 'passcode') throw new Error('SELF_REGISTRATION can be "on" only with passcode sign-in.');
  if (selfRegistration && !allowedEmailDomain) throw new Error('ALLOWED_EMAIL_DOMAIN is needed for SELF_REGISTRATION.');
  const timeZone = env.TIME_ZONE?.trim() || 'America/New_York';
  if (!isTimeZone(timeZone)) throw new Error('TIME_ZONE must be a time zone name such as America/New_York.');

  const config: Config = {
    college: env.COLLEGE_NAME?.trim() || 'The college',
    fiscalYearStartMonth: whole('FISCAL_YEAR_START_MONTH', 1, 12),
    timeZone,
    signInMode,
    managerEmails,
    managerRecovery: list(env.MANAGER_RECOVERY),
    earliestYearFloor: whole('EARLIEST_YEAR_FLOOR', 1, 100),
    maxFileBytes: whole('MAX_FILE_GB', 1, 5000) * GB,
    maxDepositBytes: whole('MAX_DEPOSIT_GB', 1, 50000) * GB,
    maxFiles: whole('MAX_FILES', 1, 10000),
    maxRetrievalFiles: wholeOr('MAX_RETRIEVAL_FILES', 2000, 1, 20000),
    maxRetrievalBytes: wholeOr('MAX_RETRIEVAL_GB', 200, 1, 50000) * GB,
    allowedEmailDomain,
    depositorEmails: list(env.DEPOSITOR_EMAILS),
    selfRegistration,
    maxRegistrationsPerDay: wholeOr('MAX_REGISTRATIONS_PER_DAY', 50, 1, 150),
    signingSecret,
    siteUrl: env.SITE_URL ?? '',
  };
  if (signInMode === 'college' && env.SIGN_IN_DOMAIN && env.USER_POOL_CLIENT_ID) {
    config.signIn = { domain: env.SIGN_IN_DOMAIN, clientId: env.USER_POOL_CLIENT_ID };
  }
  return config;
}

// ---- college sign-in tokens ---------------------------------------------------------------

export interface VerifyOptions {
  issuer: string;
  clientId: string;
  now: Date;
  /** The sign-in service's public keys. */
  keys: () => Promise<(JsonWebKey & { kid?: string })[]>;
}

function decode(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The claims of an ID token, or null unless it was signed (RS256) by the sign-in service's
 * own key, was issued by it for this tool, is an ID token and has not run out.
 */
export async function verifyIdToken(token: string, options: VerifyOptions): Promise<Record<string, unknown> | null> {
  const pieces = token.split('.');
  if (pieces.length !== 3 || pieces.some((p) => p === '')) return null;
  const header = decode(pieces[0]!);
  const claims = decode(pieces[1]!);
  if (!header || !claims || header.alg !== 'RS256' || typeof header.kid !== 'string') return null;

  try {
    const jwk = (await options.keys()).find((k) => k.kid === header.kid);
    if (!jwk || jwk.kty !== 'RSA') return null;
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    const valid = createVerify('RSA-SHA256')
      .update(`${pieces[0]}.${pieces[1]}`)
      .verify(key, Buffer.from(pieces[2]!, 'base64url'));
    if (!valid) return null;
  } catch {
    return null;
  }

  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== options.issuer || !audience.includes(options.clientId) || claims.token_use !== 'id') return null;
  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= options.now.getTime()) return null;
  return claims;
}

// ---- events ---------------------------------------------------------------------------------

export interface HttpEvent {
  rawPath: string;
  rawQueryString?: string;
  queryStringParameters?: Record<string, string | undefined>;
  headers?: Record<string, string | undefined>;
  requestContext: { http: { method: string } };
  body?: string;
  isBase64Encoded?: boolean;
}

export function toApiEvent(event: HttpEvent): ApiEvent {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(event.headers ?? {})) headers[name.toLowerCase()] = value;
  const body = event.body === undefined ? null : event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  return {
    method: event.requestContext.http.method,
    path: event.rawPath,
    headers,
    query: { ...(event.queryStringParameters ?? {}) },
    body,
  };
}

// ---- wiring ---------------------------------------------------------------------------------

const SCHEDULES_MS = 60 * 1000;
const KEYS_MS = 60 * 60 * 1000;

let deps: Deps | undefined;
let schedulesCache: { at: number; value: Schedules } | undefined;
let keysCache: { at: number; value: (JsonWebKey & { kid?: string })[] } | undefined;

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

function wire(): Deps {
  if (deps) return deps;
  const store = new S3Store(newS3Client(), need('BUCKET_NAME'));
  const index = new DynamoIndex(DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } }), need('TABLE_NAME'));
  const ses = new SESv2Client({});
  deps = {
    store,
    index,
    mailer: new SesMailer(ses, need('SENDER_EMAIL')),
    mailCheck: new SesMailCheck(ses, resendConfirmation),
    clock: new SystemClock(),
    config: configFromEnv(process.env),
    // Read at most once a minute; a newly loaded file is in use everywhere within that time.
    schedules: async () => {
      if (!schedulesCache || Date.now() - schedulesCache.at > SCHEDULES_MS) {
        schedulesCache = { at: Date.now(), value: await currentSchedules({ store, index }) };
      }
      return schedulesCache.value;
    },
  };
  return deps;
}

async function signInKeys(issuer: string): Promise<(JsonWebKey & { kid?: string })[]> {
  if (!keysCache || Date.now() - keysCache.at > KEYS_MS) {
    const response = await fetch(`${issuer}/.well-known/jwks.json`);
    if (!response.ok) throw new Error('Could not fetch the sign-in keys.');
    const data = (await response.json()) as { keys: (JsonWebKey & { kid?: string })[] };
    keysCache = { at: Date.now(), value: data.keys };
  }
  return keysCache.value;
}

export async function api(event: HttpEvent) {
  const d = wire();
  const request = toApiEvent(event);
  if (d.config.signInMode === 'college') {
    const token = /^Bearer (.+)$/i.exec(request.headers.authorization ?? '')?.[1];
    if (token) {
      const issuer = `https://cognito-idp.${need('AWS_REGION')}.amazonaws.com/${need('USER_POOL_ID')}`;
      const claims = await verifyIdToken(token, {
        issuer,
        clientId: need('USER_POOL_CLIENT_ID'),
        now: d.clock.now(),
        keys: () => signInKeys(issuer),
      });
      if (claims) request.claims = claims;
    }
  }
  // Loading a schedules file must be seen by the very next request.
  if (request.method === 'PUT' && /\/admin\/schedules$/.test(request.path)) schedulesCache = undefined;
  const result = await handler(request, d);
  if (request.method === 'PUT' && /\/admin\/schedules$/.test(request.path)) schedulesCache = undefined;
  return { statusCode: result.status, headers: result.headers, body: result.body };
}

export interface RestoreEvent {
  'detail-type'?: string;
  detail?: { bucket?: { name?: string }; object?: { key?: string } };
}

/**
 * The background function. It hears two things from the records bucket: a file brought
 * back from the archive ("Object Restore Completed"), and a job file the service writes
 * under `_admin/retrieval-jobs/` when the records manager asks for many deposits at once
 * ("Object Created"), which it works through for as long as its time allows.
 */
export async function restoreCompleted(event: RestoreEvent, context?: { getRemainingTimeInMillis?: () => number }): Promise<void> {
  const key = event.detail?.object?.key;
  if (!key || event.detail?.bucket?.name !== process.env.BUCKET_NAME) return;
  if (event['detail-type'] === 'Object Created') {
    const job = parseJobKey(key);
    if (!job) return;
    const started = Date.now();
    const timeLeft = () => context?.getRemainingTimeInMillis?.() ?? 60_000 - (Date.now() - started);
    await runRetrievalJob(wire(), job.groupId, job.round, timeLeft);
    return;
  }
  await onRestoreCompleted(wire(), key);
}
