// Routing, input checks and the error shape. Every body is checked with Zod, and every
// error is `{ error: string }` in words that can be shown to the person using the page.

import { z } from 'zod';
import {
  managerSignInFinish,
  managerSignInStart,
  passcodeSignIn,
  sessionFromClaims,
  sessionFromToken,
} from './auth';
import {
  completeDeposit,
  completeFile,
  currentFiscalYear,
  depositSummary,
  mayUseDepartment,
  openDeposit,
  partUrls,
  requireDepartment,
} from './deposits';
import {
  changePasscode,
  comeDue,
  exportCsv,
  find,
  liftHold,
  listHolds,
  loadSchedules,
  placeHold,
  setDispositionDate,
  voidDeposit,
} from './admin';
import { addAddress, isManager, listManagers, removeAddress } from './managers';
import {
  currentPersonSession,
  listPeople,
  makeManager,
  personSignInFinish,
  personSignInStart,
  register,
  registrationOpen,
  resendLink,
  setDepositor,
} from './people';
import { ApiError, PART_SIZE, type Deps, type Session } from './ports';
import {
  getRetrieval,
  listRetrievals,
  planBulkRetrieval,
  requestBulkRetrieval,
  requestRetrieval,
  retrievalDownloads,
} from './retrievals';
import { cleanDomain } from '../shared/email';
import type { Schedules } from '../shared/schedules';

export interface ApiEvent {
  method: string;
  path: string;
  /** Header names in lower case. */
  headers: Record<string, string | undefined>;
  query: Record<string, string | undefined>;
  body: string | null;
  /** College sign-in mode: the claims of an account whose token has already been verified. */
  claims?: Record<string, unknown>;
}

export interface ApiResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface Request {
  deps: Deps;
  event: ApiEvent;
  params: string[];
  /** The signed-in person. Only public routes run without one. */
  who: Session;
}

export interface Route {
  method: string;
  path: RegExp;
  access: 'public' | 'signed-in' | 'manager';
  run: (request: Request) => Promise<unknown>;
}

/** A route answers with this to send a file to save instead of JSON. */
export class Download {
  constructor(
    public readonly fileName: string,
    public readonly contentType: string,
    public readonly body: string,
  ) {}
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

function answer(status: number, body: unknown): ApiResult {
  return { status, headers: { ...JSON_HEADERS }, body: JSON.stringify(body) };
}

/** Reads and checks a JSON body. The error names the field that is wrong. */
export function readBody<T>(event: ApiEvent, schema: z.ZodType<T>): T {
  let json: unknown;
  try {
    json = JSON.parse(event.body ?? '');
  } catch {
    throw new ApiError(400, 'The request could not be read. Reload the page and try again.');
  }
  return check(json, schema);
}

export function check<T>(value: unknown, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  const field = issue.path.length > 0 ? issue.path.join('.') : 'the request';
  throw new ApiError(400, `Check "${field}": ${issue.message}`);
}

const shortText = z.string().trim().min(1).max(200);
const year = z.number().int().min(1900).max(3000);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2025-06-30.');

const SessionBody = z.object({
  department: shortText,
  passcode: z.string().min(1).max(200),
  name: shortText,
  email: z.email().max(200),
});
const ManagerStartBody = z.object({ email: z.email().max(200), passcode: z.string().min(1).max(200) });
const ManagerFinishBody = z.object({
  email: z.email().max(200),
  code: z.string().trim().regex(/^\d{6}$/, 'The code is 6 digits.'),
  /** The records manager's own name, recorded on deposits they make. */
  name: shortText.optional(),
});
const RegisterBody = z.object({ name: shortText, email: z.email().max(200) });
const PersonStartBody = z.object({ email: z.email().max(200) });
const PersonFinishBody = z.object({
  email: z.email().max(200),
  code: z.string().trim().regex(/^\d{6}$/, 'The code is 6 digits.'),
});
const DepositBody = z.object({
  department: shortText,
  series: z.string().trim().min(1).max(100),
  year,
  yearKind: z.enum(['records', 'event']),
  eventYear: year.optional(),
  title: z.string().trim().min(1).max(300),
  dateFrom: isoDate.optional(),
  dateTo: isoDate.optional(),
  note: z.string().max(2000).optional(),
  files: z
    .array(z.object({ name: z.string().max(1000), size: z.number().int().min(0) }))
    .max(10000),
});
const PartsBody = z.object({
  parts: z.array(z.number().int().min(1)).min(1).max(10),
  checksums: z.record(z.string(), z.string().min(1).max(100)),
});
const CompleteFileBody = z.object({
  parts: z
    .array(z.object({ n: z.number().int().min(1), etag: z.string().min(1).max(200), checksum: z.string().min(1).max(100) }))
    .min(1)
    .max(10000),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'This must be a SHA-256 checksum in hexadecimal.'),
});

/** What a person may see of the schedules. Staff need no liaison addresses. */
function schedulesFor(who: Session, schedules: Schedules): Schedules {
  if (who.role === 'manager') return schedules;
  const departments = schedules.departments
    .filter((d) => mayUseDepartment(who, d.name))
    .map((d) => ({ ...d, liaisonEmail: '', lines: d.lines.map((l) => ({ ...l, liaisonEmail: '' })) }));
  return { version: schedules.version, college: schedules.college, series: [], departments };
}

const DEPOSIT = '([^/]+)';

const routes: Route[] = [
  {
    method: 'GET',
    path: /^\/config$/,
    access: 'public',
    run: async ({ deps }) => ({
      college: deps.config.college,
      signInMode: deps.config.signInMode,
      fiscalYearStartMonth: deps.config.fiscalYearStartMonth,
      currentFy: currentFiscalYear(deps),
      earliestYearFloor: deps.config.earliestYearFloor,
      maxFileBytes: deps.config.maxFileBytes,
      maxDepositBytes: deps.config.maxDepositBytes,
      maxFiles: deps.config.maxFiles,
      partSize: PART_SIZE,
      // The college's email domain is public knowledge; the sign-in pages name it in their hints.
      allowedEmailDomain: cleanDomain(deps.config.allowedEmailDomain),
      // Whether people register themselves and sign in with an emailed code (people.ts).
      selfRegistration: registrationOpen(deps),
      ...(deps.config.signInMode === 'college' && deps.config.signIn ? { signIn: deps.config.signIn } : {}),
    }),
  },
  {
    // The names staff choose from before they sign in. Names only: nothing else from the
    // schedules is said to someone who is not signed in.
    method: 'GET',
    path: /^\/departments$/,
    access: 'public',
    run: async ({ deps }) => {
      let schedules: Schedules;
      try {
        schedules = await deps.schedules();
      } catch (error) {
        if (error instanceof ApiError && error.status === 503) return { departments: [] };
        throw error;
      }
      const departments = schedules.departments
        .map((d) => d.name)
        .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
      return { departments };
    },
  },
  {
    method: 'POST',
    path: /^\/session$/,
    access: 'public',
    run: async ({ deps, event }) => {
      const body = readBody(event, SessionBody);
      const token = await passcodeSignIn(deps, body.department, body.passcode, body.name, body.email);
      return { token, session: sessionFromToken(deps, token) };
    },
  },
  {
    method: 'POST',
    path: /^\/session\/manager\/start$/,
    access: 'public',
    run: async ({ deps, event }) => {
      const body = readBody(event, ManagerStartBody);
      await managerSignInStart(deps, body.passcode, body.email);
      return { sent: true };
    },
  },
  {
    method: 'POST',
    path: /^\/session\/manager\/finish$/,
    access: 'public',
    run: async ({ deps, event }) => {
      const body = readBody(event, ManagerFinishBody);
      const token = await managerSignInFinish(deps, body.email, body.code, body.name);
      return { token, session: sessionFromToken(deps, token) };
    },
  },
  {
    // Open to anyone: the answer is the same for every address in the college's domain.
    method: 'POST',
    path: /^\/register$/,
    access: 'public',
    run: async ({ deps, event }) => {
      const body = readBody(event, RegisterBody);
      await register(deps, body.name, body.email);
      return { registered: true };
    },
  },
  {
    method: 'POST',
    path: /^\/session\/person\/start$/,
    access: 'public',
    run: async ({ deps, event }) => {
      await personSignInStart(deps, readBody(event, PersonStartBody).email);
      return { sent: true };
    },
  },
  {
    method: 'POST',
    path: /^\/session\/person\/finish$/,
    access: 'public',
    run: async ({ deps, event }) => {
      const body = readBody(event, PersonFinishBody);
      const token = await personSignInFinish(deps, body.email, body.code);
      return { token, session: sessionFromToken(deps, token) };
    },
  },
  { method: 'GET', path: /^\/session$/, access: 'signed-in', run: async ({ who }) => who },
  {
    method: 'GET',
    path: /^\/schedules$/,
    access: 'signed-in',
    run: async ({ deps, who }) => schedulesFor(who, await deps.schedules()),
  },
  {
    method: 'GET',
    path: /^\/deposits\/summary$/,
    access: 'signed-in',
    run: async ({ deps, event, who }) => {
      const department = check(event.query.department, shortText);
      requireDepartment(who, department);
      return depositSummary(deps, department);
    },
  },
  {
    method: 'POST',
    path: /^\/deposits$/,
    access: 'signed-in',
    run: async ({ deps, event, who }) => openDeposit(deps, who, readBody(event, DepositBody)),
  },
  {
    method: 'POST',
    path: new RegExp(`^/deposits/${DEPOSIT}/files/${DEPOSIT}/parts$`),
    access: 'signed-in',
    run: async ({ deps, event, who, params }) => {
      const body = readBody(event, PartsBody);
      const checksums: Record<number, string> = {};
      for (const [n, sum] of Object.entries(body.checksums)) checksums[Number(n)] = sum;
      return { urls: await partUrls(deps, who, params[0]!, params[1]!, body.parts, checksums) };
    },
  },
  {
    method: 'POST',
    path: new RegExp(`^/deposits/${DEPOSIT}/files/${DEPOSIT}/complete$`),
    access: 'signed-in',
    run: async ({ deps, event, who, params }) => {
      const body = readBody(event, CompleteFileBody);
      await completeFile(deps, who, params[0]!, params[1]!, body.parts, body.sha256);
      return { complete: true };
    },
  },
  {
    method: 'POST',
    path: new RegExp(`^/deposits/${DEPOSIT}/complete$`),
    access: 'signed-in',
    run: async ({ deps, who, params }) => completeDeposit(deps, who, params[0]!),
  },
];

// ---- the records manager part ---------------------------------------------------

const reason = z.string().trim().min(1).max(1000);
const HoldBody = z.object({
  stem: z.string().max(200).optional(),
  series: z.string().max(100).optional(),
  department: z.string().max(200).optional(),
  reason,
});
const VoidBody = z.object({ reason });
const DispositionBody = z.object({ date: z.union([z.literal('permanent'), isoDate]) });
const PasscodeBody = z.object({ department: shortText, passcode: z.string().min(1).max(200) });
const FindQuery = z.object({
  number: z.string().max(200).optional(),
  department: z.string().max(200).optional(),
  series: z.string().max(100).optional(),
  fy: z.coerce.number().int().min(1900).max(3000).optional(),
});
const count = z.number().int().min(0);
const RetrievalBody = z.object({
  depositId: z.string().min(1).max(100).optional(),
  recordNumber: z.string().max(200).optional(),
  fileName: z.string().min(1).max(1000).optional(),
  /** "Get all of these back": the Find deposits search, and what the page showed it would ask for. */
  search: FindQuery.optional(),
  expect: z.object({ deposits: count, files: count, bytes: count }).optional(),
  tier: z.enum(['Bulk', 'Standard']),
});
const AddressBody = z.object({ email: z.string().trim().max(200) });
/** The depositor role: none, any department, or the departments named. */
const DepositorBody = z.object({ depositor: z.union([z.null(), z.literal('any'), z.array(shortText).min(1).max(1000)]) });
const ExportQuery =z.object({ which: z.enum(['index', 'due']).default('index') });

/** Query values with the empty ones left out, so an empty box on the page means "any". */
function given(query: ApiEvent['query']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined && value.trim() !== '') out[name] = value.trim();
  }
  return out;
}

routes.push(
  {
    method: 'GET',
    path: /^\/admin\/find$/,
    access: 'manager',
    run: async ({ deps, event }) => find(deps, check(given(event.query), FindQuery)),
  },
  { method: 'GET', path: /^\/admin\/holds$/, access: 'manager', run: async ({ deps }) => listHolds(deps) },
  {
    method: 'POST',
    path: /^\/admin\/holds$/,
    access: 'manager',
    run: async ({ deps, event, who }) => {
      const { reason: why, ...scope } = readBody(event, HoldBody);
      return { holdId: await placeHold(deps, who, scope, why) };
    },
  },
  {
    method: 'DELETE',
    path: /^\/admin\/holds\/([^/]+)$/,
    access: 'manager',
    run: async ({ deps, who, params }) => {
      await liftHold(deps, who, params[0]!);
      return { lifted: true };
    },
  },
  {
    method: 'POST',
    path: new RegExp(`^/admin/deposits/${DEPOSIT}/void$`),
    access: 'manager',
    run: async ({ deps, event, who, params }) => {
      await voidDeposit(deps, who, params[0]!, readBody(event, VoidBody).reason);
      return { voided: true };
    },
  },
  {
    method: 'PUT',
    path: new RegExp(`^/admin/deposits/${DEPOSIT}/disposition$`),
    access: 'manager',
    run: async ({ deps, event, who, params }) => {
      await setDispositionDate(deps, who, params[0]!, readBody(event, DispositionBody).date);
      return { set: true };
    },
  },
  { method: 'GET', path: /^\/admin\/due$/, access: 'manager', run: async ({ deps }) => comeDue(deps, deps.clock.now()) },
  {
    method: 'GET',
    path: /^\/admin\/export$/,
    access: 'manager',
    run: async ({ deps, event }) => {
      const { which } = check(given(event.query), ExportQuery);
      const day = deps.clock.now().toISOString().slice(0, 10);
      return new Download(`records-${which}-${day}.csv`, 'text/csv; charset=utf-8', await exportCsv(deps, which));
    },
  },
  {
    method: 'PUT',
    path: /^\/admin\/schedules$/,
    access: 'manager',
    run: async ({ deps, event, who }) => {
      const result = await loadSchedules(deps, who, event.body ?? '');
      return { loaded: result.errors.length === 0, ...result };
    },
  },
  {
    method: 'PUT',
    path: /^\/admin\/passcodes$/,
    access: 'manager',
    run: async ({ deps, event, who }) => {
      const body = readBody(event, PasscodeBody);
      await changePasscode(deps, who, body.department, body.passcode);
      return { set: true };
    },
  },
  {
    method: 'POST',
    path: /^\/admin\/retrievals$/,
    access: 'manager',
    run: async ({ deps, event, who }) => {
      const { tier, search, expect, ...target } = readBody(event, RetrievalBody);
      if (search) {
        if (!expect) throw new ApiError(400, 'Look at what would be asked for before asking for it.');
        return requestBulkRetrieval(deps, who, search, tier, expect);
      }
      return requestRetrieval(deps, who, target, tier);
    },
  },
  { method: 'GET', path: /^\/admin\/retrievals$/, access: 'manager', run: async ({ deps }) => listRetrievals(deps) },
  { method: 'GET', path: /^\/admin\/managers$/, access: 'manager', run: async ({ deps, who }) => listManagers(deps, who) },
  {
    method: 'POST',
    path: /^\/admin\/(managers|notices)$/,
    access: 'manager',
    run: async ({ deps, event, who, params }) => {
      await addAddress(deps, who, params[0] === 'managers' ? 'manager' : 'notice', readBody(event, AddressBody).email);
      return { added: true };
    },
  },
  {
    method: 'DELETE',
    path: /^\/admin\/(managers|notices)\/([^/]+)$/,
    access: 'manager',
    run: async ({ deps, who, params }) => {
      await removeAddress(deps, who, params[0] === 'managers' ? 'manager' : 'notice', params[1]!);
      return { removed: true };
    },
  },
  {
    method: 'POST',
    path: /^\/admin\/mail-link$/,
    access: 'manager',
    run: async ({ deps, event, who }) => {
      await resendLink(deps, who, readBody(event, AddressBody).email);
      return { sent: true };
    },
  },
  { method: 'GET', path: /^\/admin\/people$/, access: 'manager', run: async ({ deps, who }) => listPeople(deps, who) },
  {
    method: 'PUT',
    path: /^\/admin\/people\/([^/]+)\/depositor$/,
    access: 'manager',
    run: async ({ deps, event, who, params }) => {
      await setDepositor(deps, who, params[0]!, readBody(event, DepositorBody).depositor);
      return { set: true };
    },
  },
  {
    method: 'POST',
    path: /^\/admin\/people\/([^/]+)\/manager$/,
    access: 'manager',
    run: async ({ deps, who, params }) => {
      await makeManager(deps, who, params[0]!);
      return { added: true };
    },
  },
  {
    // What "get all of these back" would ask for. Listed before the route for one request.
    method: 'GET',
    path: /^\/admin\/retrievals\/plan$/,
    access: 'manager',
    run: async ({ deps, event, who }) => planBulkRetrieval(deps, who, check(given(event.query), FindQuery)),
  },
  {
    method: 'GET',
    path: /^\/admin\/retrievals\/([^/]+)$/,
    access: 'manager',
    run: async ({ deps, who, params }) => {
      const retrieval = await getRetrieval(deps, params[0]!);
      const now = deps.clock.now().toISOString();
      const open = retrieval.status === 'ready' && retrieval.availableUntil !== null && retrieval.availableUntil >= now;
      return { ...retrieval, downloads: open ? await retrievalDownloads(deps, who, params[0]!) : [] };
    },
  },
);

/**
 * Who is asking: a session, or the reason there is none. A records manager session is
 * checked against the stored list on every request (one read of the index), so a manager
 * who has been removed is refused at once, whatever their token says.
 */
async function identify(event: ApiEvent, deps: Deps): Promise<Session | 'nobody' | 'not-allowed'> {
  if (deps.config.signInMode === 'college') {
    if (!event.claims) return 'nobody';
    const email = typeof event.claims.email === 'string' ? event.claims.email : '';
    return sessionFromClaims(deps, event.claims, email !== '' && (await isManager(deps, email))) ?? 'not-allowed';
  }
  const header = event.headers.authorization ?? '';
  const token = /^Bearer (.+)$/i.exec(header)?.[1];
  const session = token ? sessionFromToken(deps, token) : null;
  if (!session) return 'nobody';
  if (session.role === 'manager' && !(await isManager(deps, session.email))) return 'nobody';
  // A sign-in under a role: the role is read again, so a change or removal counts at once.
  if (session.person) return (await currentPersonSession(deps, session)) ?? 'nobody';
  return session;
}

export async function handler(event: ApiEvent, deps: Deps): Promise<ApiResult> {
  try {
    const path = event.path.replace(/^\/api(?=\/)/, '').replace(/(.)\/$/, '$1');
    const who = await identify(event, deps);
    const signedIn = typeof who === 'object';

    // The records manager part is closed before anything is said about what is in it.
    if (/^\/admin(\/|$)/.test(path)) {
      if (who === 'nobody') throw new ApiError(401, 'Sign in to carry on.');
      if (!signedIn || who.role !== 'manager') throw new ApiError(403, 'This part is for the records manager.');
    }

    for (const route of routes) {
      if (route.method !== event.method) continue;
      const match = route.path.exec(path);
      if (!match) continue;
      if (route.access !== 'public') {
        if (who === 'nobody') throw new ApiError(401, 'Sign in to carry on. If you were signed in, your session has run out.');
        if (!signedIn) throw new ApiError(403, 'Your account is not allowed to use the records archive.');
        if (route.access === 'manager' && who.role !== 'manager') {
          throw new ApiError(403, 'This part is for the records manager.');
        }
      }
      const params = match.slice(1).map((p) => decodeURIComponent(p));
      const result = await route.run({ deps, event, params, who: who as Session });
      if (result instanceof Download) {
        return {
          status: 200,
          headers: {
            'content-type': result.contentType,
            'content-disposition': `attachment; filename="${result.fileName}"`,
            'cache-control': 'no-store',
          },
          body: result.body,
        };
      }
      return answer(200, result);
    }
    throw new ApiError(404, 'There is nothing at this address.');
  } catch (error) {
    if (error instanceof ApiError) return answer(error.status, { error: error.message });
    if (error instanceof URIError) return answer(400, { error: 'The address could not be read.' });
    console.error('Unexpected error', event.method, event.path, error);
    return answer(500, { error: 'Something went wrong on our side. Try again in a minute.' });
  }
}
