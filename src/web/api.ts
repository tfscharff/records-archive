// Talking to the service, and signing in. The page and the service share one address:
// everything under /api goes to the service.

import { sharedToken, type SharedToken } from './session';

export interface PageConfig {
  college: string;
  signInMode: 'passcode' | 'college';
  fiscalYearStartMonth: number;
  currentFy: number;
  earliestYearFloor: number;
  maxFileBytes: number;
  maxDepositBytes: number;
  maxFiles: number;
  partSize: number;
  /** The college's email domain, or empty when any address may sign in. */
  allowedEmailDomain: string;
  /** True when people register themselves and sign in with a code emailed to them. */
  selfRegistration: boolean;
  signIn?: { domain: string; clientId: string };
}

export interface Who {
  role: 'staff' | 'manager';
  name: string;
  email: string;
  verified: boolean;
  department?: string;
  /** Staff given a role for several departments: the ones they choose from. */
  departments?: string[];
  person?: boolean;
}

export class ApiFailure extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const TOKEN = 'records-archive.token';
const VERIFIER = 'records-archive.verifier';

/** What each sign-in form says about how long a sign-in lasts. The service ends it after 8 hours. */
export const SIGNED_IN_FOR =
  'You stay signed in for 8 hours, in every tab of this site in this browser, until you sign out or close them all. Signing out in one tab signs out every tab, so on a computer that is not yours, sign out when you are done.';

let shared: SharedToken | null = null;

/**
 * The sign-in, shared by every open tab of the site in this browser and gone once they are
 * all closed (see session.ts). Made on first use, so nothing runs when this file is loaded.
 */
export function token(): SharedToken {
  shared ??= sharedToken({
    storage: sessionStorage,
    channel: typeof BroadcastChannel === 'function' ? new BroadcastChannel('records-archive.session') : null,
    key: TOKEN,
  });
  return shared;
}

interface CallOptions {
  body?: unknown;
  /** A body that is already text, sent as it is. */
  text?: string;
  query?: Record<string, string | number | undefined>;
}

function address(path: string, query: CallOptions['query'] = {}): string {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') search.set(name, String(value));
  }
  const text = search.toString();
  return `api${path}${text ? `?${text}` : ''}`;
}

async function send(method: string, path: string, options: CallOptions): Promise<Response> {
  const headers: Record<string, string> = {};
  const bearer = token().get();
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  let body: string | undefined;
  if (options.text !== undefined) body = options.text;
  else if (options.body !== undefined) body = JSON.stringify(options.body);
  if (body !== undefined) headers['content-type'] = 'application/json';

  let response: Response;
  try {
    response = await fetch(address(path, options.query), { method, headers, body, cache: 'no-store' });
  } catch {
    throw new ApiFailure(0, 'The page could not reach the archive. Check your connection, then try again.');
  }
  if (!response.ok) {
    let message = 'Something went wrong. Try again in a minute.';
    try {
      const data = (await response.json()) as { error?: string };
      if (data.error) message = data.error;
    } catch {
      // Not JSON: keep the general message.
    }
    // The token ran out or was refused: every tab that holds it drops it.
    if (response.status === 401) token().expired();
    throw new ApiFailure(response.status, message);
  }
  return response;
}

export async function api<T>(method: string, path: string, options: CallOptions = {}): Promise<T> {
  return (await send(method, path, options)).json() as Promise<T>;
}

/** Fetches a file from the service and hands it to the browser to save. */
export async function saveFile(path: string, query: CallOptions['query'], fallbackName: string): Promise<void> {
  const response = await send('GET', path, { query });
  const name = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? fallbackName;
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Sends one part of a file straight to storage. Returns the tag storage answers with. */
export async function putPart(url: string, body: Blob, checksum: string): Promise<string> {
  const response = await fetch(url, { method: 'PUT', body, headers: { 'x-amz-checksum-sha256': checksum } });
  if (!response.ok) throw new Error('Part of a file could not be sent. Check your connection, then try again.');
  const etag = response.headers.get('etag');
  if (!etag) throw new Error('Storage did not confirm part of a file. Try again.');
  return etag;
}

// ---- the college's own sign-in ------------------------------------------------------

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

const returnAddress = () => `${location.origin}${location.pathname}`;

/** Sends the visitor to the college's sign-in page. They come back with a one-time code. */
export async function startCollegeSignIn(config: PageConfig): Promise<void> {
  if (!config.signIn) throw new Error('College sign-in is not set up yet. Tell the records manager.');
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  sessionStorage.setItem(VERIFIER, verifier);
  const challenge = base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: config.signIn.clientId,
    redirect_uri: returnAddress(),
    scope: 'openid email profile',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  location.assign(`https://${config.signIn.domain}/oauth2/authorize?${query}`);
}

/** Completes a college sign-in if the visitor has just come back from it. */
async function finishCollegeSignIn(config: PageConfig): Promise<void> {
  const code = new URLSearchParams(location.search).get('code');
  const verifier = sessionStorage.getItem(VERIFIER);
  if (!code || !verifier || !config.signIn) return;
  sessionStorage.removeItem(VERIFIER);
  history.replaceState(null, '', `${location.pathname}${location.hash}`);
  const response = await fetch(`https://${config.signIn.domain}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: config.signIn.clientId,
      code,
      redirect_uri: returnAddress(),
      code_verifier: verifier,
    }),
  });
  if (!response.ok) throw new Error('Sign-in did not finish. Try signing in again.');
  const data = (await response.json()) as { id_token?: string };
  if (data.id_token) token().set(data.id_token);
}

export interface Start {
  config: PageConfig;
  who: Who | null;
  /** Why nobody is signed in, when there is something to tell them. */
  message?: string;
}

/** Loads the settings and finds out whether someone is already signed in. */
export async function start(): Promise<Start> {
  const config = await api<PageConfig>('GET', '/config');
  let message: string | undefined;
  if (config.signInMode === 'college') {
    try {
      await finishCollegeSignIn(config);
    } catch (error) {
      message = (error as Error).message;
    }
  }
  // A tab opened from another (or beside it) takes the sign-in the open tabs share.
  await token().ready();
  // Signing out in another tab signs this one out too: start again from the sign-in page.
  token().onSignedOut(() => location.assign(location.pathname));
  if (!token().get()) return { config, who: null, message };
  try {
    return { config, who: await api<Who>('GET', '/session') };
  } catch (error) {
    // A 401 has already dropped the token in every tab; anything else drops it here only.
    token().forget();
    const failure = error as ApiFailure;
    return { config, who: null, message: failure.status === 401 ? undefined : failure.message };
  }
}

/** Signs out of every open tab of the site in this browser. */
export function signOut(): void {
  token().signOut();
  location.assign(location.pathname);
}
