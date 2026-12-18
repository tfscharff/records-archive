// The records manager page: find deposits, see what has come due, place holds, get records
// back, load schedules, set passcodes and export the index.

import { api, ApiFailure, saveFile, SIGNED_IN_FOR, signOut, start, startCollegeSignIn, token, type PageConfig, type Who } from './api';
import { $, announce, field, fill, h, newId, problemBox, show, showProblem, submitting, type Field } from './dom';
import { formatBytes, formatDate, sortedDepartments } from './view';
import { inDomain } from '../shared/email';
import type { Schedules } from '../shared/schedules';

interface DepositView {
  depositId: string;
  /** The series and year, or for a deposit made before record numbers, its old code. */
  label: string;
  oldScheme: boolean;
  status: 'incomplete' | 'complete';
  department: string;
  series: string;
  seriesName: string;
  fiscalYear: number;
  yearKind: 'records' | 'event';
  title: string;
  dateFrom: string | null;
  dateTo: string | null;
  note: string;
  uploader: { name: string; email: string; verified: boolean };
  openedAt: string;
  completedAt: string | null;
  fileCount: number;
  totalBytes: number;
  disposition: string;
  dispositionDate: string | null;
  retention: { active: string; inactive: string; total: string };
  files: { recordNumber: string; name: string; size: number; sha256: string | null; status: string }[];
  /** The record number that was looked for, when it is one of this deposit's files. */
  match?: string;
  voided: boolean;
  voidReason: string | null;
  onHold: boolean;
  holds: { holdId: string; reason: string }[];
}

interface Hold {
  holdId: string;
  scope: { stem?: string; code?: string; series?: string; department?: string };
  reason: string;
  placedBy: string;
  placedAt: string;
  liftedBy: string | null;
  liftedAt: string | null;
}

interface Retrieval {
  type: 'one';
  retrievalId: string;
  groupId: string | null;
  depositId: string;
  label: string;
  title: string;
  tier: 'Bulk' | 'Standard';
  files: { recordNumber: string; name: string; size: number }[];
  bytes: number;
  requestedBy: string;
  requestedAt: string;
  status: 'pending' | 'ready';
  readyAt: string | null;
  availableUntil: string | null;
  filesReady: number;
  filesAsked: number;
  downloads?: { recordNumber: string; name: string; url: string }[];
}

interface LeftOut {
  void: { deposits: number; files: number };
  incomplete: { deposits: number; files: number };
  alreadyAsked: { files: number; bytes: number };
}

/** "Get all of these back": one request, one retrieval for each deposit. */
interface RetrievalGroup {
  type: 'group';
  groupId: string;
  name: string;
  tier: 'Bulk' | 'Standard';
  deposits: number;
  files: number;
  bytes: number;
  leftOut: LeftOut;
  requestedBy: string;
  requestedAt: string;
  status: 'pending' | 'ready';
  readyAt: string | null;
  availableUntil: string | null;
  filesReady: number;
  filesAsked: number;
  members: Retrieval[];
}

type RetrievalEntry = Retrieval | RetrievalGroup;

interface BulkPlan {
  name: string;
  deposits: number;
  files: number;
  bytes: number;
  leftOut: LeftOut;
  onHold: number;
  limits: { files: number; bytes: number };
  tooBig: string | null;
}

/** What Find deposits was last asked, as the service reads it. */
type FindQuery = { number?: string; department?: string; series?: string; fy?: string };

type Section = 'find' | 'due' | 'holds' | 'retrievals' | 'schedules' | 'passcodes' | 'people' | 'managers' | 'export';

const app = $('app');
let config: PageConfig;
let who: Who | null = null;
let schedules: Schedules | null = null;
let current: Section = 'find';

const day = (iso: string | null) => (iso ? formatDate(iso) : 'not set');
const heading = (text: string) => {
  document.title = `${text}: records manager`;
  return h('h2', null, text);
};
const actions = (...buttons: (HTMLElement | null)[]) => h('div', { class: 'actions' }, buttons);
const primary = (text: string) => h('button', { type: 'submit', class: 'button' }, text);

/** The loaded departments as choices for a list, in alphabetical order, after a first choice. */
function departmentOptions(first: string): { value: string; label: string }[] {
  const names = sortedDepartments((schedules?.departments ?? []).map((d) => d.name));
  return [{ value: '', label: first }, ...names.map((name) => ({ value: name, label: name }))];
}

function facts(rows: [string, string | Node | null][]): HTMLElement {
  return h(
    'dl',
    { class: 'facts' },
    rows.filter(([, value]) => value !== null && value !== '').map(([name, value]) => h('div', { class: 'facts__row' }, h('dt', null, name), h('dd', null, value))),
  );
}

/** Handles a failed call: back to sign-in if the session ran out, otherwise shown in the box. */
function failed(error: unknown, box: HTMLElement): void {
  if (error instanceof ApiFailure && error.status === 401) {
    who = null;
    drawChrome();
    signIn('You have been signed out because your session ran out. Sign in again to carry on.');
    return;
  }
  showProblem(box, error instanceof Error ? error.message : 'Something went wrong. Try again.');
}

/** Wires a form: checks the required fields, then runs the work with the button turned off. */
function onSubmit(form: HTMLFormElement, button: HTMLButtonElement, box: HTMLElement, required: Field[], work: () => Promise<void>): void {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    let first: Field | null = null;
    for (const f of required) {
      const missing = f.input.value.trim() === '';
      f.error(missing ? (f.input instanceof HTMLSelectElement ? 'Choose one from the list.' : 'Fill this in.') : undefined);
      if (missing) first ??= f;
    }
    if (first) {
      first.input.focus();
      return;
    }
    void submitting(button, box, async () => {
      try {
        await work();
      } catch (error) {
        if (error instanceof ApiFailure && error.status === 401) failed(error, box);
        else throw error;
      }
    });
  });
}

// ---- chrome -------------------------------------------------------------------------------

const SECTIONS: [Section, string][] = [
  ['find', 'Find deposits'],
  ['due', 'Come due'],
  ['holds', 'Holds'],
  ['retrievals', 'Get records back'],
  ['schedules', 'Schedules'],
  ['passcodes', 'Passcodes'],
  ['people', 'People'],
  ['managers', 'Records managers'],
  ['export', 'Export'],
];

function drawChrome(): void {
  $('college').textContent = `${config.college} records archive`;
  const account = $('account');
  const sections = $('sections');
  account.hidden = sections.hidden = !who;
  if (!who) return;
  account.replaceChildren(
    h('span', { class: 'masthead__who' }, who.name),
    h('a', { href: 'index.html' }, 'Staff page'),
    h('button', { type: 'button', class: 'button button--quiet button--small', onClick: signOut }, 'Sign out'),
  );
  sections.replaceChildren(
    h(
      'ul',
      null,
      SECTIONS.filter(([id]) => (id !== 'passcodes' || config.signInMode === 'passcode') && (id !== 'people' || config.selfRegistration)).map(([id, text]) =>
        h('li', null, h('button', { type: 'button', class: 'sections__link', 'aria-current': id === current ? 'page' : null, onClick: () => open(id) }, text)),
      ),
    ),
  );
}

/** Stops the Get records back list checking for progress, when another part is opened. */
let stopChecking: (() => void) | null = null;

function open(section: Section): void {
  stopChecking?.();
  current = section;
  drawChrome();
  ({ find: findSection, due: dueSection, holds: holdsSection, retrievals: retrievalsSection, schedules: schedulesSection, passcodes: passcodesSection, people: peopleSection, managers: managersSection, export: exportSection })[section]();
}

// ---- sign in ------------------------------------------------------------------------------

function signIn(message?: string): void {
  const title = heading('Sign in');
  const box = problemBox();
  const note = message ? h('div', { class: 'notice' }, h('p', null, message)) : null;

  if (config.signInMode === 'college') {
    const button = h('button', { type: 'button', class: 'button' }, 'Sign in with your college account');
    button.addEventListener('click', () => submitting(button, box, () => startCollegeSignIn(config)));
    show(app, title, note, box, h('p', null, 'This page is for the records manager. Sign in with the college account that was set up for it.'), actions(button));
    return;
  }

  const name = field({ label: 'Your name', hint: 'Shown as the sender on any records you send to the archive yourself.', required: true, autocomplete: 'name' });
  const domain = config.allowedEmailDomain;
  const email = field({
    label: 'Your email address',
    hint: `One of the records manager addresses set up for the archive${domain ? `, at ${domain}` : ''}.`,
    type: 'email',
    required: true,
    autocomplete: 'email',
  });
  const passcode = field({
    label: 'Records manager passcode',
    hint: 'If no passcode has been set yet, choose one now, at least 12 characters long. It becomes the passcode once you enter the code we email you.',
    type: 'password',
    required: true,
    autocomplete: 'current-password',
  });
  const button = primary('Email me a sign-in code');
  const form = h('form', { novalidate: true }, name.root, email.root, passcode.root, h('p', { class: 'small' }, SIGNED_IN_FOR), actions(button));
  onSubmit(form, button, box, [name, email, passcode], async () => {
    if (domain && !inDomain(email.value(), domain)) {
      email.error(`Use your ${domain} email address.`);
      email.input.focus();
      return;
    }
    email.error();
    await api('POST', '/session/manager/start', { body: { email: email.value(), passcode: passcode.input.value } });
    codeStep(email.value(), name.value());
  });
  show(app, title, note, box, form);
}

function codeStep(email: string, name: string): void {
  const title = heading('Enter the code we emailed you');
  const box = problemBox();
  const code = field({ label: 'Sign-in code', hint: `6 digits, sent to ${email}. It works once, for 10 minutes.`, inputmode: 'numeric', maxlength: 6, required: true, autocomplete: 'one-time-code' });
  const button = primary('Sign in');
  const form = h('form', { novalidate: true }, code.root, actions(button, h('button', { type: 'button', class: 'button button--quiet', onClick: () => signIn() }, 'Start again')));
  onSubmit(form, button, box, [code], async () => {
    const result = await api<{ token: string; session: Who }>('POST', '/session/manager/finish', { body: { email, code: code.value(), name } });
    token().set(result.token);
    who = result.session;
    await enter();
  });
  show(app, title, box, form);
}

async function enter(): Promise<void> {
  if (who?.role !== 'manager') {
    drawChrome();
    show(app, heading('This page is for the records manager'), h('p', null, 'Your account can send records to the archive, but it cannot open this page.'), h('p', null, h('a', { href: 'index.html' }, 'Go to the staff page')));
    $('sections').hidden = true;
    return;
  }
  try {
    schedules = await api<Schedules>('GET', '/schedules');
  } catch (error) {
    if (error instanceof ApiFailure && error.status === 401) throw error;
    schedules = null; // Not loaded yet: the Schedules part is where to load them.
  }
  const wanted = /^#retrieval=(.+)$/.exec(location.hash)?.[1];
  if (wanted) {
    current = 'retrievals';
    drawChrome();
    retrievalsSection(decodeURIComponent(wanted));
  } else {
    open(schedules ? current : 'schedules');
  }
}

// ---- deposits -------------------------------------------------------------------------------

function estimate(bytes: number, tier: 'Bulk' | 'Standard'): string {
  const gb = bytes / 1024 ** 3;
  const dollars = gb * (tier === 'Bulk' ? 0.0025 : 0.02) + gb * 0.09;
  return dollars < 0.01 ? 'less than $0.01' : `about $${dollars.toFixed(2)}`;
}

function depositCard(d: DepositView, refresh: () => void): HTMLElement {
  const box = problemBox();
  const flags = [
    d.voided ? `Void: ${d.voidReason}` : null,
    d.status === 'incomplete' ? 'Not finished: the files were never all sent' : null,
    ...d.holds.map((hold) => `On hold: ${hold.reason}`),
  ].filter(Boolean) as string[];

  // A file of a deposit made before record numbers is asked for by its name; any other by its number.
  const fileKey = (f: DepositView['files'][number]) => (d.oldScheme ? f.name : f.recordNumber);
  const tools: HTMLElement[] = [];
  if (d.status === 'complete') {
    const what = field({
      label: 'What to get back',
      required: true,
      value: d.match ?? '',
      options: [
        { value: '', label: `The whole deposit (${d.fileCount} files, ${formatBytes(d.totalBytes)})` },
        ...d.files.map((f) => ({ value: fileKey(f), label: `${d.oldScheme ? '' : `${f.recordNumber}: `}${f.name} (${formatBytes(f.size)})` })),
      ],
    });
    const speed = field({
      label: 'How fast',
      required: true,
      options: [
        { value: 'Bulk', label: 'Within 48 hours (cheapest)' },
        { value: 'Standard', label: 'Within 12 hours' },
      ],
    });
    const cost = h('p', { class: 'small', 'aria-live': 'polite' });
    const price = () => {
      const bytes = what.value() ? (d.files.find((f) => fileKey(f) === what.value())?.size ?? 0) : d.totalBytes;
      cost.textContent = `${formatBytes(bytes)}. Rough cost to bring back and download: ${estimate(bytes, speed.value() as 'Bulk')}. This is an estimate; storage prices change.`;
    };
    what.input.addEventListener('change', price);
    speed.input.addEventListener('change', price);
    price();
    const button = primary('Ask for these records');
    const form = h('form', { novalidate: true }, what.root, speed.root, cost, actions(button));
    onSubmit(form, button, box, [], async () => {
      const one = what.value() ? { [d.oldScheme ? 'fileName' : 'recordNumber']: what.value() } : {};
      await api('POST', '/admin/retrievals', { body: { depositId: d.depositId, tier: speed.value(), ...one } });
      open('retrievals');
    });
    tools.push(h('details', null, h('summary', null, 'Get these records back', h('span', { class: 'visually-hidden' }, `: ${d.title}`)), form));
  }
  {
    const date = field({ label: 'Disposition date', hint: 'The day these records come due. Leave empty and choose "Keep permanently" for records that never come due.', type: 'date', value: d.dispositionDate && d.dispositionDate !== 'permanent' ? d.dispositionDate : '' });
    const button = primary('Save the date');
    const keep = h('button', { type: 'button', class: 'button button--quiet' }, 'Keep permanently');
    const form = h('form', { novalidate: true }, date.root, actions(button, keep));
    const save = async (value: string) => {
      await api('PUT', `/admin/deposits/${d.depositId}/disposition`, { body: { date: value } });
      announce('Date saved.');
      refresh();
    };
    onSubmit(form, button, box, [date], () => save(date.value()));
    keep.addEventListener('click', () => void submitting(keep, box, () => save('permanent')));
    tools.push(h('details', null, h('summary', null, 'Change the disposition date', h('span', { class: 'visually-hidden' }, `: ${d.title}`)), form));
  }
  if (!d.voided) {
    const why = field({ label: 'Reason', hint: 'For example "sent to the wrong series". The files stay where they are; the deposit just stops counting.', required: true, maxlength: 1000 });
    const button = primary('Mark as void');
    const form = h('form', { novalidate: true }, why.root, actions(button));
    onSubmit(form, button, box, [why], async () => {
      await api('POST', `/admin/deposits/${d.depositId}/void`, { body: { reason: why.value() } });
      announce('Deposit marked as void.');
      refresh();
    });
    tools.push(h('details', null, h('summary', null, 'Mark as a mistake (void)', h('span', { class: 'visually-hidden' }, `: ${d.title}`)), form));
  }

  return h(
    'li',
    { class: `card${d.voided ? ' card--void' : ''}` },
    h('h3', null, h('span', { class: 'card__code' }, d.label), ' ', d.title),
    flags.length > 0 ? h('ul', { class: 'flags' }, flags.map((f) => h('li', null, f))) : null,
    facts([
      ['Record numbers', d.oldScheme ? `None for each file: sent before record numbers, under the code ${d.label}` : `${d.label}, then the date sent and a running number, one for each file`],
      ['Department', d.department],
      ['Series', `${d.series} ${d.seriesName}`],
      [d.yearKind === 'event' ? 'Year of the event' : 'Year of the records', `FY${d.fiscalYear}`],
      ['Dates of the records', d.dateFrom || d.dateTo ? `${d.dateFrom ?? 'not given'} to ${d.dateTo ?? 'not given'}` : null],
      ['Sent by', `${d.uploader.name}, ${d.uploader.email}${d.uploader.verified ? '' : ' (name and address not verified)'}`],
      ['Sent on', day(d.completedAt ?? d.openedAt)],
      ['Retention in the schedule', `Active ${d.retention.active || 'none'}, inactive ${d.retention.inactive || 'none'}, total ${d.retention.total || 'none'}`],
      ['Disposition', `${d.disposition}; ${d.dispositionDate === 'permanent' ? 'kept permanently' : d.dispositionDate ? `due ${day(d.dispositionDate)}` : 'date to be set by you'}`],
      ['Note', d.note || null],
      ['Deposit number', d.depositId],
    ]),
    d.files.length > 0
      ? h(
          'details',
          { open: d.match !== undefined },
          h('summary', null, `${d.fileCount} file${d.fileCount === 1 ? '' : 's'}, ${formatBytes(d.totalBytes)}`, h('span', { class: 'visually-hidden' }, ` in ${d.title}`)),
          h(
            'ul',
            { class: 'file-list' },
            d.files.map((f) => {
              const found = d.match !== undefined && f.recordNumber === d.match;
              return h(
                'li',
                { class: found ? 'file-list__match' : null, 'aria-current': found ? 'true' : null },
                d.oldScheme ? null : h('span', { class: 'record-number' }, f.recordNumber),
                h('span', { class: 'file-list__name' }, f.name),
                h('span', { class: 'file-list__size' }, `${formatBytes(f.size)}${f.status === 'complete' ? '' : ', not sent'}`),
                found ? h('strong', null, 'The one you looked for') : null,
              );
            }),
          ),
        )
      : null,
    box,
    tools,
  );
}

function results(deposits: DepositView[], refresh: () => void, empty: string): HTMLElement {
  if (deposits.length === 0) return h('p', null, empty);
  return h('div', null, h('p', { class: 'small' }, `${deposits.length} deposit${deposits.length === 1 ? '' : 's'}.`), h('ul', { class: 'cards' }, deposits.map((d) => depositCard(d, refresh))));
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a "get all of these back" request leaves out, in words; empty when it leaves out nothing. */
function leftOutLines(left: LeftOut): string[] {
  return [
    left.void.deposits > 0 ? `${plural(left.void.deposits, 'void deposit')} (${plural(left.void.files, 'file')}): marked as mistakes.` : '',
    left.incomplete.deposits > 0 ? `${plural(left.incomplete.deposits, 'unfinished deposit')}: its files were never all sent.` : '',
    left.alreadyAsked.files > 0
      ? `${plural(left.alreadyAsked.files, 'file')} (${formatBytes(left.alreadyAsked.bytes)}) already asked for, and still on the way back or ready to download under Get records back.`
      : '',
  ].filter(Boolean);
}

/**
 * "Get all of these back" under a list of found deposits. It shows what would be asked for,
 * what is left out and the rough cost, and asks for nothing until it is confirmed.
 */
function bulkControl(query: FindQuery, count: number): HTMLElement {
  const box = problemBox();
  const start = h('button', { type: 'button', class: 'button button--quiet', 'aria-expanded': 'false', 'aria-controls': 'bulk-confirm' }, 'Get all of these back', h('span', { class: 'visually-hidden' }, ` (${plural(count, 'deposit')})`));
  const wrap = h('div', { class: 'bulk' }, actions(start), box);
  const close = (panel: HTMLElement) => {
    panel.remove();
    start.setAttribute('aria-expanded', 'false');
    start.focus();
  };
  start.addEventListener('click', () =>
    void submitting(start, box, async () => {
      wrap.querySelector('#bulk-confirm')?.remove();
      const plan = await api<BulkPlan>('GET', '/admin/retrievals/plan', { query });
      const title = h('h4', { id: 'bulk-confirm-title', tabindex: '-1' }, `Get all of these back: ${plan.name}`);
      const panelBox = problemBox();
      const panel = h('section', { id: 'bulk-confirm', class: 'bulk__confirm', 'aria-labelledby': 'bulk-confirm-title' }, title, panelBox);
      const cancel = h('button', { type: 'button', class: 'button button--quiet' }, 'Cancel');
      cancel.addEventListener('click', () => close(panel));
      const left = leftOutLines(plan.leftOut);
      const leftList = left.length > 0 ? h('ul', null, left.map((line) => h('li', null, line))) : 'Nothing.';

      if (plan.tooBig) {
        panel.append(h('div', { class: 'notice notice--warning' }, h('p', null, h('strong', null, 'Too much for one request. '), plan.tooBig)), actions(cancel));
      } else if (plan.files === 0) {
        panel.append(h('p', null, 'There is nothing left to ask for. Everything this search finds is left out:'), leftList, actions(cancel));
      } else {
        const speed = field({
          label: 'How fast',
          required: true,
          options: [
            { value: 'Bulk', label: 'Within 48 hours (cheapest)' },
            { value: 'Standard', label: 'Within 12 hours' },
          ],
        });
        const ask = primary(`Ask for all ${plural(plan.deposits, 'deposit')}`);
        const form = h(
          'form',
          { novalidate: true },
          facts([
            ['Deposits', String(plan.deposits)],
            ['Files', String(plan.files)],
            ['Total size', formatBytes(plan.bytes)],
            ['Rough cost to bring back and download', `Within 48 hours: ${estimate(plan.bytes, 'Bulk')}. Within 12 hours: ${estimate(plan.bytes, 'Standard')}. This is an estimate; storage prices change.`],
            ['Left out', leftList],
            ['On hold', plan.onHold > 0 ? `${plural(plan.onHold, 'deposit')} on hold ${plan.onHold === 1 ? 'is' : 'are'} included. A hold stops records being destroyed, not being got back.` : null],
          ]),
          speed.root,
          h('p', { class: 'small' }, 'Nothing is asked for until you choose the button below. You get one email when every file is back, and each file can then be downloaded for 7 days.'),
          actions(ask, cancel),
        );
        onSubmit(form, ask, panelBox, [], async () => {
          const search: Record<string, string | number> = {};
          for (const [name, value] of Object.entries(query)) if (value) search[name] = name === 'fy' ? Number(value) : value;
          const result = await api<{ groupId: string }>('POST', '/admin/retrievals', {
            body: { search, expect: { deposits: plan.deposits, files: plan.files, bytes: plan.bytes }, tier: speed.value() },
          });
          current = 'retrievals';
          drawChrome();
          retrievalsSection(result.groupId);
          announce(`Asked for ${plural(plan.files, 'file')} from ${plural(plan.deposits, 'deposit')}.`);
        });
        panel.append(form);
      }
      wrap.append(panel);
      start.setAttribute('aria-expanded', 'true');
      title.focus();
    }),
  );
  return wrap;
}

function findSection(): void {
  const box = problemBox();
  const out = h('div', { class: 'results' });
  const number = field({
    label: 'Record number',
    hint: 'A whole record number, such as 220.01.2025.202612113, finds the deposit that file is in. The start of one, such as 220.01.2025 or 220.01, finds everything under it, deposits sent before record numbers included. When more than one deposit is found, you can get them all back at once.',
  });
  const department = field({ label: 'Department', options: departmentOptions('All departments') });
  const series = field({ label: 'Series number', hint: 'For example 220-01.' });
  const fy = field({ label: 'Fiscal year', hint: 'Four digits, for example 2025.', inputmode: 'numeric', maxlength: 4 });
  const button = primary('Find');
  const form = h('form', { novalidate: true, class: 'filters' }, number.root, department.root, series.root, fy.root, actions(button));
  const search = async () => {
    // "Get all of these back" asks for what this search found, whatever is typed in the boxes later.
    const query: FindQuery = { number: number.value(), department: department.value(), series: series.value(), fy: fy.value() };
    const found = await api<DepositView[]>('GET', '/admin/find', { query });
    fill(
      out,
      h('h3', { tabindex: '-1' }, 'Results'),
      found.length > 1 ? bulkControl(query, found.length) : null,
      results(found, () => void search().catch((e) => failed(e, box)), 'No deposits match. Leave every box empty to see them all.'),
    );
    announce(`${found.length} deposit${found.length === 1 ? '' : 's'} found.`);
  };
  onSubmit(form, button, box, [], search);
  show(app, heading('Find deposits'), h('p', null, 'Look records up by record number, or narrow the list. This reads the index only: nothing is brought back from the archive.'), box, form, out);
}

function dueSection(): void {
  const box = problemBox();
  const out = h('div', { class: 'results' }, h('p', null, 'Loading…'));
  const save = h('button', { type: 'button', class: 'button button--quiet' }, 'Download this list as a spreadsheet file');
  save.addEventListener('click', () => void submitting(save, box, () => saveFile('/admin/export', { which: 'due' }, 'records-due.csv')));
  const load = () =>
    api<DepositView[]>('GET', '/admin/due')
      .then((due) => out.replaceChildren(results(due, load, 'Nothing has come due.')))
      .catch((e) => failed(e, box));
  show(app, heading('Come due'), h('p', null, 'Deposits whose disposition date has passed. Deposits on hold, void deposits and permanent records are left out. Nothing is destroyed by this page: this list is for you to act on.'), box, actions(save), out);
  void load();
}

// ---- holds ---------------------------------------------------------------------------------

function holdsSection(): void {
  const box = problemBox();
  const out = h('div', { class: 'results' }, h('p', null, 'Loading…'));
  const kind = field({
    label: 'Hold everything in',
    required: true,
    options: [
      { value: 'stem', label: 'one series and year' },
      { value: 'series', label: 'one series' },
      { value: 'department', label: 'one department' },
    ],
  });
  const value = field({ label: 'Which one', hint: 'The series and year as record numbers start, such as 220.01.2025, or the series number, such as 220-01.', required: true });
  const department = field({ label: 'Which department', required: true, options: departmentOptions('Choose a department') });
  const why = field({ label: 'Reason', hint: 'For example the name of the legal matter or audit.', required: true, maxlength: 1000 });
  const required = [value, why];
  const showWhich = () => {
    const byDepartment = kind.value() === 'department';
    value.root.hidden = byDepartment;
    department.root.hidden = !byDepartment;
    required[0] = byDepartment ? department : value;
  };
  kind.input.addEventListener('change', showWhich);
  showWhich();
  const button = primary('Place the hold');
  const form = h('form', { novalidate: true }, kind.root, value.root, department.root, why.root, actions(button));
  const load = () =>
    api<Hold[]>('GET', '/admin/holds')
      .then((holds) => {
        const scopeText = (hold: Hold) =>
          hold.scope.stem
            ? `Series and year ${hold.scope.stem}`
            : hold.scope.code
              ? `Record code ${hold.scope.code}`
              : hold.scope.series
                ? `Series ${hold.scope.series}`
                : `Department ${hold.scope.department}`;
        const row = (hold: Hold) => {
          const lift = h('button', { type: 'button', class: 'button button--quiet button--small' }, 'Lift this hold', h('span', { class: 'visually-hidden' }, ` on ${scopeText(hold)}`));
          lift.addEventListener('click', () =>
            void submitting(lift, box, async () => {
              await api('DELETE', `/admin/holds/${encodeURIComponent(hold.holdId)}`);
              announce('Hold lifted.');
              void load();
            }),
          );
          return h(
            'li',
            { class: 'card' },
            h('h3', null, scopeText(hold)),
            facts([
              ['Reason', hold.reason],
              ['Placed', `${day(hold.placedAt)} by ${hold.placedBy}`],
              ['Lifted', hold.liftedAt ? `${day(hold.liftedAt)} by ${hold.liftedBy}` : null],
            ]),
            hold.liftedAt ? null : actions(lift),
          );
        };
        const active = holds.filter((x) => !x.liftedAt);
        const lifted = holds.filter((x) => x.liftedAt);
        fill(
          out,
          h('h3', null, 'Holds in force'),
          active.length > 0 ? h('ul', { class: 'cards' }, active.map(row)) : h('p', null, 'No holds are in force.'),
          lifted.length > 0 ? h('details', null, h('summary', null, `Lifted holds (${lifted.length})`), h('ul', { class: 'cards' }, lifted.map(row))) : null,
        );
      })
      .catch((e) => failed(e, box));
  onSubmit(form, button, box, required, async () => {
    await api('POST', '/admin/holds', { body: { [kind.value()]: required[0]!.value(), reason: why.value() } });
    value.input.value = '';
    department.input.value = '';
    why.input.value = '';
    announce('Hold placed.');
    void load();
  });
  show(app, heading('Holds'), h('p', null, 'A hold keeps deposits off the "Come due" list, including deposits made after the hold was placed.'), box, form, out);
  void load();
}

// ---- retrievals -----------------------------------------------------------------------------

const speedText = (tier: 'Bulk' | 'Standard') => (tier === 'Bulk' ? 'within 48 hours' : 'within 12 hours');
const isOpen = (r: { status: string; availableUntil: string | null }, now: string) => r.status === 'ready' && r.availableUntil !== null && r.availableUntil >= now;
const entryId = (e: RetrievalEntry) => (e.type === 'group' ? e.groupId : e.retrievalId);

/** Where a request has got to, in words. */
function stateText(e: RetrievalEntry, now: string): string {
  if (e.type === 'group') {
    if (e.status === 'pending') {
      const asking = e.filesAsked < e.files ? ` The archive has been asked for ${e.filesAsked} of them so far.` : '';
      return `Being brought back: ${e.filesReady} of ${e.files} files ready.${asking} You will get one email when all are ready.`;
    }
    return isOpen(e, now) ? `Ready: all ${e.files} files. Download by ${day(e.availableUntil)}.` : 'Put away again. Ask for these records once more if you still need them.';
  }
  if (e.status === 'pending') {
    const some = e.files.length > 1 ? ` ${e.filesReady} of ${e.files.length} files ready.` : '';
    return `Being brought back.${some} You will get an email when the files are ready.`;
  }
  return isOpen(e, now) ? `Ready. Download by ${day(e.availableUntil)}.` : 'Put away again. Ask for these records once more if you still need them.';
}

/** "Show download links" for one retrieval, and the place the links appear. */
function downloads(r: Retrieval, box: HTMLElement, showNow: boolean): HTMLElement[] {
  const links = h('div', { 'aria-live': 'polite' });
  const showLinks = async () => {
    const detail = await api<Retrieval>('GET', `/admin/retrievals/${encodeURIComponent(r.retrievalId)}`);
    links.replaceChildren(
      h('p', { class: 'small' }, 'These links work for 15 minutes. Choose "Show download links" again for new ones.'),
      h(
        'ul',
        { class: 'file-list' },
        (detail.downloads ?? []).map((d) => h('li', null, h('span', { class: 'record-number' }, d.recordNumber), h('a', { href: d.url, download: d.name }, `Download ${d.name}`))),
      ),
    );
  };
  const button = h('button', { type: 'button', class: 'button button--small' }, 'Show download links', h('span', { class: 'visually-hidden' }, ` for ${r.label}, ${r.title}`));
  button.addEventListener('click', () => void submitting(button, box, showLinks));
  if (showNow) void showLinks().catch((e) => failed(e, box));
  return [actions(button), links];
}

const CHECK_EVERY_MS = 30_000;

function retrievalsSection(openId?: string): void {
  stopChecking?.();
  const box = problemBox();
  const out = h('div', { class: 'results' }, h('p', null, 'Loading…'));
  /** The status of each request on show, updated in place as files come back, and read out politely. */
  const shown = new Map<string, { status: string; text: HTMLElement }>();
  const draw = (list: RetrievalEntry[]) => {
    const now = new Date().toISOString();
    shown.clear();
    const status = (e: RetrievalEntry) => {
      const text = h('span', { 'aria-live': 'polite' }, stateText(e, now));
      shown.set(entryId(e), { status: e.status, text });
      return text;
    };
    const one = (r: Retrieval) =>
      h(
        'li',
        { class: 'card', id: `retrieval-${r.retrievalId}` },
        h('h3', null, h('span', { class: 'card__code' }, r.files.length === 1 ? r.files[0]!.recordNumber : r.label), ' ', r.title),
        facts([
          ['Status', status(r)],
          ['Files', `${r.files.length}, ${formatBytes(r.bytes)}: ${r.files.slice(0, 5).map((f) => (f.recordNumber === r.label ? f.name : `${f.recordNumber} ${f.name}`)).join(', ')}${r.files.length > 5 ? ', and more' : ''}`],
          ['Asked for', `${day(r.requestedAt)} by ${r.requestedBy}, ${speedText(r.tier)}`],
        ]),
        isOpen(r, now) ? downloads(r, box, r.retrievalId === openId) : null,
      );
    const member = (r: Retrieval) =>
      h(
        'li',
        null,
        h('h4', null, h('span', { class: 'card__code' }, r.label), ' ', r.title),
        h('p', { class: 'small' }, `${plural(r.files.length, 'file')}, ${formatBytes(r.bytes)}. ${r.status === 'ready' ? (isOpen(r, now) ? `Ready. Download by ${day(r.availableUntil)}.` : 'Put away again.') : `${r.filesReady} of ${r.files.length} ready.`}`),
        isOpen(r, now) ? downloads(r, box, false) : null,
      );
    const group = (g: RetrievalGroup) => {
      const left = leftOutLines(g.leftOut);
      const readyMembers = g.members.filter((m) => m.status === 'ready').length;
      return h(
        'li',
        { class: 'card', id: `retrieval-${g.groupId}` },
        h('h3', null, g.name, h('span', { class: 'small card__count' }, `, ${plural(g.deposits, 'deposit')}, ${plural(g.files, 'file')}`)),
        facts([
          ['Status', status(g)],
          ['Size', formatBytes(g.bytes)],
          ['Left out when asked', left.length > 0 ? h('ul', null, left.map((line) => h('li', null, line))) : null],
          ['Asked for', `${day(g.requestedAt)} by ${g.requestedBy}, ${speedText(g.tier)}, all at once`],
        ]),
        h(
          'details',
          { open: g.groupId === openId },
          h('summary', null, `The ${plural(g.deposits, 'deposit')} (${readyMembers} ready)`, h('span', { class: 'visually-hidden' }, ` in ${g.name}`)),
          h('ul', { class: 'members' }, g.members.map(member)),
        ),
      );
    };
    fill(out, list.length > 0 ? h('ul', { class: 'cards' }, list.map((e) => (e.type === 'group' ? group(e) : one(e)))) : h('p', null, 'Nothing has been asked for yet.'));
  };
  const load = () =>
    api<RetrievalEntry[]>('GET', '/admin/retrievals')
      .then(draw)
      .catch((e) => failed(e, box));

  /** Looks for progress. Changes the words in place; redraws only when something is newly ready and focus is not in the list. */
  const check = async () => {
    const list = await api<RetrievalEntry[]>('GET', '/admin/retrievals');
    const now = new Date().toISOString();
    const newlyReady = list.filter((e) => e.status === 'ready' && shown.get(entryId(e))?.status === 'pending');
    const unknown = list.some((e) => !shown.has(entryId(e)));
    if ((newlyReady.length > 0 || unknown) && !out.contains(document.activeElement)) {
      draw(list);
      for (const e of newlyReady) announce(`${e.type === 'group' ? e.name : e.label} is ready to download.`);
      return;
    }
    for (const e of list) {
      const place = shown.get(entryId(e));
      const words = stateText(e, now);
      if (place && place.text.textContent !== words) place.text.textContent = words;
    }
  };
  const timer = window.setInterval(() => void check().catch((e) => failed(e, box)), CHECK_EVERY_MS);
  stopChecking = () => {
    window.clearInterval(timer);
    stopChecking = null;
  };
  const again = h('button', { type: 'button', class: 'button button--quiet button--small' }, 'Check for progress now');
  again.addEventListener('click', () => void submitting(again, box, check));
  const number = field({ label: 'Record number of one file', hint: 'For example 220.01.2025.202612113, as it appears in the email sent when the file was deposited.', required: true, maxlength: 200 });
  const speed = field({
    label: 'How fast',
    required: true,
    options: [
      { value: 'Bulk', label: 'Within 48 hours (cheapest)' },
      { value: 'Standard', label: 'Within 12 hours' },
    ],
  });
  const ask = primary('Ask for this file');
  const form = h('form', { novalidate: true }, number.root, speed.root, actions(ask));
  onSubmit(form, ask, box, [number], async () => {
    await api('POST', '/admin/retrievals', { body: { recordNumber: number.value(), tier: speed.value() } });
    number.input.value = '';
    announce('Asked for. It is at the top of the list below.');
    await load();
  });
  const go = h('button', { type: 'button', class: 'button button--quiet', onClick: () => open('find') }, 'Find deposits to get back');
  show(
    app,
    heading('Get records back'),
    h(
      'p',
      null,
      'Ask for one file by its record number here. To get back a whole deposit, find it and choose "Get these records back". To get back everything a search finds, such as a whole series (220.01) or a series and year (220.01.2025), search under Find deposits and choose "Get all of these back". Bringing files back from the archive takes up to 12 or 48 hours. They can then be downloaded for 7 days.',
    ),
    box,
    form,
    actions(go),
    h('div', { class: 'results__head' }, h('p', { class: 'small' }, 'This list checks for progress every 30 seconds.'), again),
    out,
  );
  void load();
}

// ---- schedules, passcodes, export --------------------------------------------------------------

function schedulesSection(): void {
  const box = problemBox();
  const out = h('div', { class: 'results', tabindex: '-1' });
  const file = field({ label: 'Schedules file', hint: 'The .json file made from your two spreadsheet tables with the schedules:build tool.', type: 'file', accept: '.json,application/json', required: true });
  const button = primary('Check and load this file');
  const form = h('form', { novalidate: true }, file.root, actions(button));
  onSubmit(form, button, box, [file], async () => {
    const chosen = (file.input as HTMLInputElement).files?.[0];
    if (!chosen) return;
    const result = await api<{ loaded: boolean; errors: string[]; warnings: string[]; counts?: { series: number; departments: number; lines: number } }>('PUT', '/admin/schedules', { text: await chosen.text() });
    if (result.loaded) schedules = await api<Schedules>('GET', '/schedules');
    const list = (title: string, items: string[]) => (items.length > 0 ? [h('h4', null, `${title} (${items.length})`), h('ul', null, items.map((i) => h('li', null, i)))] : []);
    const counts = result.counts;
    fill(
      out,
      h('h3', null, result.loaded ? 'Loaded. This file is now in use.' : 'Not loaded. The file in use has not changed.'),
      result.loaded && counts
        ? facts([
            ['Series loaded', String(counts.series)],
            ['Departments loaded', String(counts.departments)],
            ['Department lines loaded', `${counts.lines} (one for each series a department uses)`],
            ['Warnings', String(result.warnings.length)],
          ])
        : null,
      result.loaded ? h('p', null, `Version ${schedules?.version}. Deposits already made keep the values they were made with.`) : h('p', null, 'Fix the errors in your spreadsheet tables, build the file again, and load it again.'),
      ...list('Errors', result.errors),
      ...list('Warnings', result.warnings),
    );
    out.focus();
    drawChrome();
  });
  const now = schedules
    ? facts([
        ['In use', `Version ${schedules.version}`],
        ['Series', String(schedules.series.length)],
        ['Departments', schedules.departments.map((d) => `${d.name} (${d.lines.length})`).join(', ')],
      ])
    : h('div', { class: 'notice notice--warning' }, h('p', null, h('strong', null, 'No schedules are loaded yet. '), 'Staff cannot deposit anything until you load a schedules file.'));
  show(app, heading('Schedules'), now, h('p', null, 'Loading a new file replaces the one in use. The old one is kept. A file with errors is not loaded.'), box, form, out);
}

function passcodesSection(): void {
  const box = problemBox();
  const done = h('p', { role: 'status' });
  const department = field({
    label: 'Passcode for',
    required: true,
    options: [...departmentOptions('Choose a department'), { value: 'manager', label: 'The records manager (this page)' }],
  });
  const passcode = field({
    label: 'New passcode',
    hint: 'At least 8 characters for a department, 12 for the records manager. Three or four unrelated words work well. It replaces the old passcode at once.',
    required: true,
    autocomplete: 'off',
    maxlength: 200,
  });
  const button = primary('Set the passcode');
  const form = h('form', { novalidate: true }, department.root, passcode.root, actions(button));
  onSubmit(form, button, box, [department, passcode], async () => {
    done.textContent = '';
    await api('PUT', '/admin/passcodes', { body: { department: department.value(), passcode: passcode.input.value } });
    const link = `${location.origin}${location.pathname.replace(/admin\.html$/, '')}?department=${encodeURIComponent(department.value())}`;
    done.textContent = department.value() === 'manager' ? 'Passcode set for the records manager.' : `Passcode set for ${department.value()}. Send staff this link, and the passcode separately: ${link}`;
    passcode.input.value = '';
  });
  show(app, heading('Passcodes'), h('p', null, 'Each department has its own passcode, which lets its staff send records and nothing else. Passcodes are stored scrambled, so nobody can read one back: set a new one if it is forgotten.'), box, form, done);
}

// ---- records managers ---------------------------------------------------------------------------

type MailState = 'can-receive' | 'waiting' | 'unknown';
interface Address {
  email: string;
  from: 'install' | 'recovery' | 'page';
  addedBy: string;
  addedAt: string;
  you?: boolean;
  mail?: MailState;
}
interface Managers {
  managers: Address[];
  notices: Address[];
  sandbox: boolean | null;
}

function managersSection(): void {
  const box = problemBox();
  const out = h('div', { class: 'results' }, h('p', null, 'Loading…'));
  const added = (a: Address) =>
    a.from === 'install' ? 'From the install settings' : a.from === 'recovery' ? `Put back by the AWS administrator, ${day(a.addedAt)}` : `Added ${day(a.addedAt)} by ${a.addedBy}`;
  const mailText: Record<MailState, string> = {
    'can-receive': 'Can receive email.',
    waiting: 'Waiting for them to confirm the link AWS emailed them. Until they do, no email from the archive reaches them.',
    unknown: 'Could not check whether email reaches this address.',
  };

  /** The heading of a list, which takes the focus when a change redraws the list. */
  const listHeading = (id: string, text: string) => h('h3', { id, tabindex: -1 }, text);
  const focusHeading = (id: string) => document.getElementById(id)?.focus();

  const row = (a: Address, kind: 'managers' | 'notices', removable: boolean) => {
    const parts: (HTMLElement | null)[] = [];
    if (a.mail === 'waiting') {
      const again = h('button', { type: 'button', class: 'button button--quiet button--small' }, 'Send the link again', h('span', { class: 'visually-hidden' }, ` to ${a.email}`));
      again.addEventListener('click', () =>
        void submitting(again, box, async () => {
          await api('POST', '/admin/mail-link', { body: { email: a.email } });
          announce(`AWS has been asked to email the link to ${a.email} again.`);
          await load(kind === 'managers' ? 'managers-title' : 'notices-title');
        }),
      );
      parts.push(again);
    }
    if (removable) {
      const remove = h('button', { type: 'button', class: 'button button--quiet button--small' }, 'Remove', h('span', { class: 'visually-hidden' }, ` ${a.email}`));
      remove.addEventListener('click', () =>
        void submitting(remove, box, async () => {
          await api('DELETE', `/admin/${kind}/${encodeURIComponent(a.email)}`);
          announce(`${a.email} removed.`);
          await load(kind === 'managers' ? 'managers-title' : 'notices-title');
        }),
      );
      parts.push(remove);
    }
    return h(
      'li',
      { class: 'card' },
      h('h4', null, a.email, a.you ? ' (you)' : ''),
      facts([
        ['Added', added(a)],
        ['Email', a.mail ? mailText[a.mail] : null],
      ]),
      parts.length > 0 ? actions(...parts) : null,
    );
  };

  const addForm = (kind: 'managers' | 'notices', label: string, hint: string, buttonText: string) => {
    const email = field({ label, hint, type: 'email', required: true, autocomplete: 'off', maxlength: 200 });
    const button = primary(buttonText);
    const form = h('form', { novalidate: true }, email.root, actions(button));
    onSubmit(form, button, box, [email], async () => {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value())) {
        email.error('Enter an email address, like name@example.edu.');
        email.input.focus();
        return;
      }
      email.error();
      await api('POST', `/admin/${kind}`, { body: { email: email.value() } });
      announce(`${email.value().toLowerCase()} added.`);
      email.input.value = '';
      await load(kind === 'managers' ? 'managers-title' : 'notices-title');
    });
    return form;
  };

  const domain = config.allowedEmailDomain;
  const managerForm = addForm(
    'managers',
    'Add a records manager',
    `Their email address${domain ? ` at ${domain}` : ''}. They sign in on this page with the records manager passcode and a code we email them, and can do everything you can.`,
    'Add this records manager',
  );
  const noticeForm = addForm('notices', 'Also send deposit notices to', 'An email address that gets a copy of every deposit notice. It gives no other access: it cannot sign in here.', 'Add this address');

  async function load(focusId?: string): Promise<void> {
    try {
      const list = await api<Managers>('GET', '/admin/managers');
      const several = list.managers.length > 1;
      fill(
        out,
        list.sandbox === true
          ? h(
              'div',
              { class: 'notice' },
              h('p', null, 'The archive can only email addresses that have confirmed a link AWS emailed them. When you add an address, AWS emails it that link. Ask the person to open it.'),
            )
          : null,
        listHeading('managers-title', 'Records managers'),
        several
          ? null
          : h('div', { class: 'notice notice--warning' }, h('p', null, 'You are the only records manager, so nobody can be removed. Add a second records manager, so the archive is not left without one if you leave or lose access.')),
        h('ul', { class: 'cards' }, list.managers.map((a) => row(a, 'managers', several && !a.you))),
        managerForm,
        listHeading('notices-title', 'Also send deposit notices to'),
        list.notices.length > 0 ? h('ul', { class: 'cards' }, list.notices.map((a) => row(a, 'notices', true))) : h('p', null, 'No other addresses. Deposit notices go to the person who sent the records, their department liaison and the records managers.'),
        noticeForm,
      );
      if (focusId) focusHeading(focusId);
    } catch (error) {
      failed(error, box);
    }
  }

  show(
    app,
    heading('Records managers'),
    h(
      'p',
      null,
      'Records managers can use this page. Any of them can add another, or remove another; nobody can remove themselves, and the last one cannot be removed. Every change is written to the log. Records managers also get every deposit notice.',
    ),
    box,
    out,
  );
  void load();
}

// ---- people who registered themselves -------------------------------------------------------------

type Depositor = 'any' | string[];
interface Person {
  email: string;
  name: string;
  registeredAt: string | null;
  state: 'waiting' | 'link-ran-out' | 'confirmed' | 'not-registered';
  linkSentAt: string | null;
  manager: boolean;
  you: boolean;
  depositor: Depositor | null;
  roleBy: string | null;
  roleAt: string | null;
}
interface People {
  people: Person[];
  notChecked: number;
}

function peopleSection(): void {
  const box = problemBox();
  const out = h('div', { class: 'results' }, h('p', null, 'Loading…'));
  const names = sortedDepartments((schedules?.departments ?? []).map((d) => d.name));
  const called = (p: Person) => (p.name ? `${p.name}, ${p.email}` : p.email);
  const hidden = (text: string) => h('span', { class: 'visually-hidden' }, text);

  const roleText = (p: Person) =>
    p.manager
      ? 'Records manager: can use this page, and send records for any department.'
      : p.depositor === 'any'
        ? 'Can send records for any department.'
        : p.depositor
          ? `Can send records for ${p.depositor.join(', ')}.`
          : 'None. They cannot sign in.';
  const addressText: Record<Person['state'], string | null> = {
    waiting: 'Waiting for them to open the link emailed to them.',
    'link-ran-out': 'They did not open the link within 24 hours, so it no longer works. Send it again, or ask them to register again.',
    confirmed: 'Confirmed: they opened the link.',
    'not-registered': null,
  };

  /** The form that sets, changes or takes away what one confirmed person may do. */
  const roleTools = (p: Person) => {
    const what = field({
      label: 'What they may do',
      required: true,
      value: p.depositor === null ? 'none' : p.depositor === 'any' ? 'any' : 'some',
      options: [
        { value: 'none', label: 'Nothing: they cannot sign in' },
        { value: 'some', label: 'Send records for the departments ticked below' },
        { value: 'any', label: 'Send records for any department' },
      ],
    });
    const groupError = h('p', { class: 'field__error', id: newId('error'), hidden: true });
    const ticks = names.map((name) => {
      const id = newId('tick');
      const input = h('input', { type: 'checkbox', id, value: name, checked: Array.isArray(p.depositor) && p.depositor.includes(name) });
      return { input, row: h('div', { class: 'choice' }, input, h('label', { for: id }, name)) };
    });
    const group = h(
      'fieldset',
      { 'aria-describedby': groupError.id },
      h('legend', null, 'Departments'),
      groupError,
      ticks.length > 0 ? ticks.map((t) => t.row) : h('p', null, 'No schedules are loaded yet, so there are no departments to tick.'),
    );
    const showGroup = () => {
      group.hidden = what.value() !== 'some';
    };
    what.input.addEventListener('change', showGroup);
    showGroup();
    const save = primary('Save');
    save.append(hidden(` what ${called(p)} may do`));
    const promote = h('button', { type: 'button', class: 'button button--quiet' }, 'Make a records manager', hidden(`: ${called(p)}`));
    const form = h('form', { novalidate: true }, what.root, group, actions(save, promote));
    onSubmit(form, save, box, [], async () => {
      groupError.hidden = true;
      let depositor: Depositor | null = null;
      if (what.value() === 'any') depositor = 'any';
      if (what.value() === 'some') {
        depositor = ticks.filter((t) => t.input.checked).map((t) => t.input.value);
        if (depositor.length === 0) {
          groupError.hidden = false;
          groupError.textContent = 'Problem: tick at least one department.';
          (ticks[0]?.input ?? what.input).focus();
          return;
        }
      }
      await api('PUT', `/admin/people/${encodeURIComponent(p.email)}/depositor`, { body: { depositor } });
      announce(`Saved what ${called(p)} may do.`);
      await load('people-title');
    });
    promote.addEventListener('click', () =>
      void submitting(promote, box, async () => {
        await api('POST', `/admin/people/${encodeURIComponent(p.email)}/manager`);
        announce(`${called(p)} is now a records manager.`);
        await load('people-title');
      }),
    );
    return h('details', null, h('summary', null, 'Change what they may do', hidden(`: ${called(p)}`)), form);
  };

  const card = (p: Person) => {
    let again: HTMLButtonElement | null = null;
    if (p.state === 'waiting' || p.state === 'link-ran-out') {
      const button = h('button', { type: 'button', class: 'button button--quiet button--small' }, 'Send the link again', hidden(` to ${p.email}`));
      button.addEventListener('click', () =>
        void submitting(button, box, async () => {
          await api('POST', '/admin/mail-link', { body: { email: p.email } });
          announce(`The link has been sent to ${p.email} again.`);
          await load('people-title');
        }),
      );
      again = button;
    }
    return h(
      'li',
      { class: 'card' },
      h('h4', null, p.name || p.email, p.you ? ' (you)' : ''),
      facts([
        ['Email address', p.name ? p.email : null],
        ['Registered', p.registeredAt ? day(p.registeredAt) : 'Did not register here: added as a records manager by address.'],
        ['Their address', addressText[p.state]],
        ['Role', roleText(p)],
        ['Role decided', p.depositor && p.roleAt ? `${day(p.roleAt)} by ${p.roleBy}` : null],
      ]),
      again ? actions(again) : null,
      p.manager ? h('p', { class: 'small' }, 'To take the records manager role away, use Records managers.') : null,
      p.state === 'confirmed' && !p.manager ? roleTools(p) : null,
    );
  };

  const group = (id: string | null, title: string, people: Person[], empty: string) => [
    h('h3', id ? { id, tabindex: -1 } : null, `${title} (${people.length})`),
    people.length > 0 ? h('ul', { class: 'cards' }, people.map(card)) : h('p', null, empty),
  ];

  async function load(focusId?: string): Promise<void> {
    try {
      const list = await api<People>('GET', '/admin/people');
      const waiting = list.people.filter((p) => p.state === 'waiting' || p.state === 'link-ran-out');
      const withRole = list.people.filter((p) => p.manager || p.depositor !== null);
      const fresh = list.people.filter((p) => p.state === 'confirmed' && !p.manager && p.depositor === null);
      fill(
        out,
        list.notChecked > 0
          ? h('div', { class: 'notice' }, h('p', null, `${plural(list.notChecked, 'more person', 'more people')} still waiting ${list.notChecked === 1 ? 'was' : 'were'} not looked up this time. Choose "Look again" to look them up.`))
          : null,
        ...group('people-title', 'Confirmed, with no role yet', fresh, 'Nobody is waiting for you to decide.'),
        ...group(null, 'Waiting to confirm their address', waiting, 'Nobody.'),
        ...group(null, 'With a role', withRole, 'Nobody.'),
      );
      if (focusId) document.getElementById(focusId)?.focus();
    } catch (error) {
      failed(error, box);
    }
  }

  const look = h('button', { type: 'button', class: 'button button--quiet button--small' }, 'Look again');
  look.addEventListener('click', () => void submitting(look, box, () => load('people-title')));
  show(
    app,
    heading('People'),
    h(
      'p',
      null,
      'People register themselves on the staff page and confirm their email address by opening a link emailed to them. Until you give someone a role here, they cannot sign in. A person with a role signs in on the staff page with a code emailed to them. Every change is written to the log.',
    ),
    box,
    h('div', { class: 'results__head' }, h('p', { class: 'small' }, 'Opening this list looks up who has confirmed since last time.'), look),
    out,
  );
  void load();
}

function exportSection(): void {
  const box = problemBox();
  const all = h('button', { type: 'button', class: 'button' }, 'Download the whole index');
  const due = h('button', { type: 'button', class: 'button button--quiet' }, 'Download what has come due');
  all.addEventListener('click', () => void submitting(all, box, () => saveFile('/admin/export', { which: 'index' }, 'records-index.csv')));
  due.addEventListener('click', () => void submitting(due, box, () => saveFile('/admin/export', { which: 'due' }, 'records-due.csv')));
  show(app, heading('Export'), h('p', null, 'A spreadsheet file (CSV) with one row for each file: its record number, name and size, then its deposit: department, series, year, who sent it, retention and disposition.'), box, actions(all, due));
}

// ---- start ----------------------------------------------------------------------------------

async function main(): Promise<void> {
  try {
    const started = await start();
    config = started.config;
    who = started.who;
    // A department passcode never opens this page: such a session is set aside so the
    // records manager can sign in.
    if (config.signInMode === 'passcode' && who && who.role !== 'manager') {
      token().forget();
      who = null;
    }
    drawChrome();
    if (!who) signIn(started.message);
    else await enter();
  } catch (error) {
    app.replaceChildren(h('div', { class: 'notice notice--problem', role: 'alert' }, h('p', null, h('strong', null, 'This page could not start. '), (error as Error).message), h('p', null, 'Reload the page to try again.')));
  }
}

void main();
