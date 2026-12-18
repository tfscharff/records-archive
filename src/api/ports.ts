// Everything the service needs from outside itself sits behind these interfaces.
// `memory.ts` has in-memory versions for tests and local work; `aws.ts` has the real ones.

import type { Schedules } from '../shared/schedules';

/** One uploaded part: its number, the tag the store gave back, and its SHA-256 (base64). */
export interface Part {
  n: number;
  etag: string;
  checksum?: string;
}

export interface ObjectStore {
  /** Starts an upload whose parts are each checked against a SHA-256 checksum. Returns the upload id. */
  startUpload(key: string, storageClass: 'DEEP_ARCHIVE'): Promise<string>;
  /**
   * Short-lived addresses the browser sends parts to. `checksums` holds the base64
   * SHA-256 of each part; the store refuses a part that does not match it.
   */
  partUrls(
    key: string,
    uploadId: string,
    partNumbers: number[],
    checksums?: Record<number, string>,
  ): Promise<Record<number, string>>;
  finishUpload(key: string, uploadId: string, parts: Part[]): Promise<void>;
  abortUpload(key: string, uploadId: string): Promise<void>;
  /** Writes a small text object in the standard class, so it can be read at once. */
  putText(key: string, body: string): Promise<void>;
  getText(key: string): Promise<string | null>;
  /**
   * Asks for an archived object to be brought back for `days` days. 'available' means a
   * restored copy is already there, so no completion notice will follow.
   */
  requestRestore(key: string, tier: 'Bulk' | 'Standard', days: number): Promise<'started' | 'available'>;
  downloadUrl(key: string, seconds: number): Promise<string>;
  exists(key: string): Promise<boolean>;
}

export type ItemKind =
  | 'deposit'
  | 'file'
  | 'hold'
  | 'void'
  | 'retrieval'
  | 'retrieval-group'
  | 'retrieval-member'
  | 'restore'
  | 'audit'
  | 'passcode'
  | 'signin'
  | 'schedules'
  | 'counter'
  | 'manager'
  | 'notice-address'
  | 'person';

export interface IndexItem {
  pk: string;
  sk: string;
  kind: ItemKind;
  /** Seconds since 1970 after which the table may drop the item. Used for sign-in items only. */
  expires?: number;
  [field: string]: unknown;
}

/** The named fields of an item type, as sent to the page: no keys and no open-ended fields. */
export type Fields<T extends IndexItem, Drop extends string = never> = {
  [K in keyof T as string extends K ? never : K extends 'pk' | 'sk' | 'kind' | 'expires' | Drop ? never : K]: T[K];
};

export interface Index {
  put(item: IndexItem): Promise<void>;
  get(pk: string, sk: string): Promise<IndexItem | null>;
  query(pk: string, skPrefix?: string): Promise<IndexItem[]>;
  scan(kind: IndexItem['kind']): Promise<IndexItem[]>;
  /** Writes the item only if nothing has its key yet. False when something already does. */
  putIfAbsent(item: IndexItem): Promise<boolean>;
  /**
   * Adds `count` to a running count in one atomic step, starting from 0, and returns the
   * new total. The caller has the numbers from `total - count + 1` to `total` to itself.
   */
  reserve(pk: string, sk: string, count: number): Promise<number>;
}

export interface Mailer {
  send(to: string[], subject: string, text: string): Promise<void>;
}

/** Whether an address can be sent email yet. */
export type MailState = 'can-receive' | 'waiting' | 'unknown';

/**
 * While the email service only lets the archive send to addresses that have confirmed a link
 * (the AWS "sandbox"), this tells which have, and asks for the link to be sent.
 */
export interface MailCheck {
  /** True while only confirmed addresses can be sent to; false once any can; null if it could not be checked. */
  sandboxed(): Promise<boolean | null>;
  state(address: string): Promise<MailState>;
  /**
   * Asks for a confirmation link to be emailed to the address. With `again`, the address has
   * been asked before and the link is sent once more. Without it, an address the email
   * service turns out to know already is sent the link again too, so a link always goes out.
   */
  askToConfirm(address: string, again: boolean): Promise<void>;
}

export interface Clock {
  now(): Date;
  /** Four random characters, a to z and 0 to 9. */
  random(): string;
}

export interface Config {
  college: string;
  fiscalYearStartMonth: number;
  /** The college's own time zone (an IANA name such as 'America/New_York'), for the date in a record number. */
  timeZone: string;
  signInMode: 'passcode' | 'college';
  /**
   * The records managers the install starts with. They fill the stored list only while it is
   * empty (see managers.ts); after that the stored list is the only authority.
   */
  managerEmails: string[];
  /**
   * Recovery, set by the AWS administrator only: while not empty, the stored list of records
   * managers is replaced by these addresses, once for each different list given.
   */
  managerRecovery: string[];
  earliestYearFloor: number;
  maxFileBytes: number;
  maxDepositBytes: number;
  maxFiles: number;
  /** The most files one "get all of these back" request may ask for. */
  maxRetrievalFiles: number;
  /** The most bytes, all files together, one "get all of these back" request may ask for. */
  maxRetrievalBytes: number;
  /** College sign-in mode: only addresses in this domain are let in. */
  allowedEmailDomain: string;
  /** College sign-in mode: if not empty, only these addresses may deposit. */
  depositorEmails: string[];
  /**
   * Passcode mode: people may register themselves with an address in `allowedEmailDomain`,
   * confirm it, and sign in with an emailed code once a records manager gives them a role
   * (see people.ts). Department passcodes keep working beside it.
   */
  selfRegistration: boolean;
  /** The most confirmation links registration may ask for in one day, all addresses together. */
  maxRegistrationsPerDay: number;
  /** Signs session tokens and one-time codes. */
  signingSecret: string;
  /** Where the page lives, for links in email. Empty when not known. */
  siteUrl: string;
  /** College sign-in mode: what the page needs to send people to the college's sign-in. */
  signIn?: { domain: string; clientId: string };
}

export interface Session {
  role: 'staff' | 'manager';
  name: string;
  email: string;
  verified: boolean;
  /** Staff: the one department they may deposit for. Missing when they choose (any, or `departments`). */
  department?: string;
  /** Staff with a role for several departments: the ones they may choose from. */
  departments?: string[];
  /**
   * True for a sign-in by emailed code under a role a records manager gave (people.ts). Such
   * a session's departments are read from the stored role on every request, not from the token.
   */
  person?: boolean;
}

export interface Deps {
  store: ObjectStore;
  index: Index;
  mailer: Mailer;
  mailCheck: MailCheck;
  clock: Clock;
  config: Config;
  schedules: () => Promise<Schedules>;
}

/** An error whose message is safe and plain enough to show to the person using the page. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const PART_SIZE = 16 * 1024 * 1024;
export const RESTORE_DAYS = 7;
