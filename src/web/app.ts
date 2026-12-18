// The staff page: sign in, choose the kind of record and the year, describe the records,
// add files, check, send. One step is on screen at a time, and the "box label" beside it
// fills in as choices are made.

import { api, ApiFailure, putPart, SIGNED_IN_FOR, signOut, start, startCollegeSignIn, token, type PageConfig, type Who } from './api';
import { $, announce, field, fill, h, newId, problemBox, show, showProblem, submitting } from './dom';
import { uploadFile } from './upload';
import { inDomain } from '../shared/email';
import {
  describeSeries,
  dispositionSummary,
  earlyNote,
  formatBytes,
  manySmallFiles,
  partialStem,
  choosesDepartment,
  departmentFromLink,
  sortedDepartments,
  yearDates,
  type SeriesView,
} from './view';
import type { Department, DepartmentLine, Schedules } from '../shared/schedules';

interface Opened {
  depositId: string;
  stem: string;
  partSize: number;
  files: { fileId: string; name: string; recordNumber: string }[];
}

interface Completed {
  stem: string;
  files: { name: string; recordNumber: string }[];
  noticeSent: boolean;
}

const NUMBERS_EXPLAINED = 'Each file gets its own record number when it is sent: this beginning, then the date it was sent and a running number.';

interface State {
  config: PageConfig;
  who: Who | null;
  schedules: Schedules | null;
  department: Department | null;
  deposited: Record<string, Record<number, number>>;
  line: DepartmentLine | null;
  view: SeriesView | null;
  year: number | null;
  eventYear: number | null;
  title: string;
  dateFrom: string;
  dateTo: string;
  note: string;
  files: File[];
  opened: Opened | null;
  sent: Set<string>;
  sending: boolean;
}

const STEPS = 5;
const app = $('app');
let state: State;

function fresh(config: PageConfig, who: Who | null): State {
  return {
    config,
    who,
    schedules: null,
    department: null,
    deposited: {},
    line: null,
    view: null,
    year: null,
    eventYear: null,
    title: '',
    dateFrom: '',
    dateTo: '',
    note: '',
    files: [],
    opened: null,
    sent: new Set(),
    sending: false,
  };
}

function stepHeading(step: number | null, text: string): HTMLElement {
  document.title = `${text}: send records to the archive`;
  return h(
    'h2',
    { class: 'step-title' },
    step === null ? null : h('span', { class: 'step-title__count' }, `Step ${step} of ${STEPS}`),
    h('span', { class: 'step-title__text' }, text),
  );
}

const actions = (...buttons: (HTMLElement | null)[]) => h('div', { class: 'actions' }, buttons);
const primary = (text: string) => h('button', { type: 'submit', class: 'button' }, text);
const secondary = (text: string, onClick: () => void) =>
  h('button', { type: 'button', class: 'button button--quiet', onClick }, text);

function facts(rows: [string, string | Node | null][]): HTMLElement {
  return h(
    'dl',
    { class: 'facts' },
    rows.filter(([, value]) => value !== null && value !== '').map(([name, value]) => h('div', { class: 'facts__row' }, h('dt', null, name), h('dd', null, value))),
  );
}

// ---- the box label --------------------------------------------------------------------

function drawLabel(): void {
  const label = $('label');
  const s = state;
  if (!s.who || !s.department) {
    label.hidden = true;
    return;
  }
  const stem = partialStem(s.line?.number ?? null, s.year);
  const known = s.line !== null && s.year !== null;
  const total = s.files.reduce((sum, f) => sum + f.size, 0);
  label.hidden = false;
  label.replaceChildren(
    h('h2', { class: 'label__title', id: 'label-title' }, 'Record numbers start'),
    h(
      'p',
      { class: 'label__code' },
      h('span', { 'aria-hidden': 'true' }, stem),
      h('span', { class: 'visually-hidden' }, known ? stem : s.line ? `${stem.replace(/\.\?+$/, '')}, then the year, which is not chosen yet.` : 'Not chosen yet.'),
    ),
    h('p', { class: 'label__note' }, NUMBERS_EXPLAINED),
    h(
      'div',
      { class: 'label__rows' },
      facts([
        ['Department', s.department.name],
        ['Series', s.line ? `${s.line.number} ${s.line.name}` : 'Not chosen yet'],
        ['Year', s.year !== null ? `FY${s.year}` : 'Not chosen yet'],
        ['Files', s.files.length > 0 ? `${s.files.length}, ${formatBytes(total)}` : 'None yet'],
      ]),
    ),
  );
}

function drawAccount(): void {
  const account = $('account');
  $('college').textContent = `${state.config.college} records archive`;
  if (!state.who) {
    account.hidden = true;
    return;
  }
  account.hidden = false;
  fill(
    account,
    h('span', { class: 'masthead__who' }, state.who.department ? `${state.who.name}, ${state.who.department}` : state.who.name),
    state.who.role === 'manager' ? h('a', { href: 'admin.html' }, 'Records manager page') : null,
    h('button', { type: 'button', class: 'button button--quiet button--small', onClick: confirmSignOut }, 'Sign out'),
  );
}

function confirmSignOut(): void {
  if (state.sending && !window.confirm('Files are still being sent. If you sign out now, this deposit will not be finished. Sign out?')) return;
  state.sending = false;
  signOut();
}

/** If the session has run out, goes back to sign-in and says why. Otherwise passes the error on. */
function signedOut(error: unknown): boolean {
  if (error instanceof ApiFailure && error.status === 401) {
    state.who = null;
    drawAccount();
    drawLabel();
    signInStep('You have been signed out because your session ran out. Sign in again to carry on. What you had chosen is still here.');
    return true;
  }
  return false;
}

// ---- sign in ----------------------------------------------------------------------------

function signInStep(message?: string): void {
  const heading = stepHeading(null, 'Sign in');
  const box = problemBox();
  const note = message ? h('div', { class: 'notice' }, h('p', null, message)) : null;

  if (state.config.signInMode === 'college') {
    const button = h('button', { type: 'button', class: 'button' }, 'Sign in with your college account');
    button.addEventListener('click', () => submitting(button, box, () => startCollegeSignIn(state.config)));
    show(app, heading, note, box, h('p', null, 'Use the same account you use for college email.'), actions(button));
    return;
  }

  // A link that names a department came with a department passcode, so it opens that form.
  if (state.config.selfRegistration && !new URLSearchParams(location.search).has('department')) {
    emailSignIn(note);
    return;
  }
  passcodeRoute(note);
}

/** The department passcode form, once the list of departments has been fetched. */
function passcodeRoute(note: HTMLElement | null): void {
  show(app, stepHeading(null, 'Sign in'), h('p', null, 'Loading…'));
  api<{ departments: string[] }>('GET', '/departments').then(
    ({ departments }) => passcodeSignIn(departments, note),
    (error) => {
      const box = problemBox();
      show(app, stepHeading(null, 'Sign in'), box);
      showProblem(box, `${(error as Error).message} Reload the page to try again.`);
    },
  );
}

function passcodeSignIn(names: string[], note: HTMLElement | null): void {
  const heading = stepHeading(null, 'Sign in');
  const box = problemBox();
  if (names.length === 0) {
    show(
      app,
      stepHeading(null, 'The archive is not set up yet'),
      h('p', null, 'No departments have been added to the archive yet, so nobody can sign in. Contact the records manager.'),
    );
    return;
  }
  const departments = sortedDepartments(names);
  const department = field({
    label: 'Department',
    value: departmentFromLink(departments, state.who?.department ?? new URLSearchParams(location.search).get('department')),
    required: true,
    options: [{ value: '', label: 'Choose your department' }, ...departments.map((name) => ({ value: name, label: name }))],
  });
  const passcode = field({
    label: 'Department passcode',
    hint: 'Your department was given a passcode for the archive. Ask your records liaison if you do not have it.',
    type: 'password',
    required: true,
    autocomplete: 'current-password',
  });
  const name = field({ label: 'Your name', required: true, autocomplete: 'name' });
  const domain = state.config.allowedEmailDomain;
  const email = field({
    label: 'Your college email address',
    hint: domain
      ? `Your ${domain} address. We send the record numbers here when your deposit is done.`
      : 'We send the record numbers here when your deposit is done.',
    type: 'email',
    required: true,
    autocomplete: 'email',
  });
  const button = primary('Sign in');
  const form = h(
    'form',
    { novalidate: true },
    department.root,
    passcode.root,
    name.root,
    email.root,
    h('p', { class: 'small' }, SIGNED_IN_FOR),
    actions(button, state.config.selfRegistration ? secondary('Sign in with a code sent to your email instead', () => emailSignIn(null)) : null),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const fields = [department, passcode, name, email];
    let first: (typeof fields)[number] | null = null;
    for (const f of fields) {
      const missing = f.input.value.trim() === '';
      f.error(missing ? (f === department ? 'Choose your department.' : 'Fill this in.') : undefined);
      if (missing) first ??= f;
    }
    if (!first && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value())) {
      email.error(`Enter an email address, like name@${domain || 'example.edu'}.`);
      first = email;
    } else if (!first && domain && !inDomain(email.value(), domain)) {
      email.error(`Use your ${domain} email address.`);
      first = email;
    }
    if (first) {
      first.input.focus();
      return;
    }
    void submitting(button, box, async () => {
      const result = await api<{ token: string; session: Who }>('POST', '/session', {
        body: { department: department.value(), passcode: passcode.input.value, name: name.value(), email: email.value() },
      });
      token().set(result.token);
      state.who = result.session;
      await afterSignIn();
    });
  });
  show(app, heading, note, box, form);
}

// ---- sign in with an emailed code, and registering ------------------------------------------

/** Checks a college email address typed into a form. Shows the problem and returns false if it will not do. */
function goodAddress(email: ReturnType<typeof field>): boolean {
  const domain = state.config.allowedEmailDomain;
  let problem: string | undefined;
  if (email.value() === '') problem = 'Fill this in.';
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value())) problem = `Enter an email address, like name@${domain || 'example.edu'}.`;
  else if (domain && !inDomain(email.value(), domain)) problem = `Use your ${domain} email address.`;
  email.error(problem);
  if (problem) email.input.focus();
  return !problem;
}

function emailSignIn(note: HTMLElement | null): void {
  const heading = stepHeading(null, 'Sign in');
  const box = problemBox();
  const domain = state.config.allowedEmailDomain;
  const email = field({
    label: 'Your college email address',
    hint: `Your ${domain} address. We email it a sign-in code.`,
    type: 'email',
    required: true,
    autocomplete: 'email',
  });
  const button = primary('Email me a sign-in code');
  const form = h('form', { novalidate: true }, email.root, h('p', { class: 'small' }, SIGNED_IN_FOR), actions(button));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!goodAddress(email)) return;
    void submitting(button, box, async () => {
      await api('POST', '/session/person/start', { body: { email: email.value() } });
      personCodeStep(email.value());
    });
  });
  show(
    app,
    heading,
    note,
    box,
    h('p', null, 'This works once you have registered and a records manager has given you access.'),
    form,
    h('h3', null, 'Other ways in'),
    h('p', null, 'If you have not used the archive before, register first. If your department was given a passcode, you can use that.'),
    actions(secondary('Register', registerStep), secondary('Use a department passcode', () => passcodeRoute(null))),
  );
}

function personCodeStep(email: string): void {
  const heading = stepHeading(null, 'Enter the code we emailed you');
  const box = problemBox();
  const code = field({ label: 'Sign-in code', hint: '6 digits. It works once, for 10 minutes.', inputmode: 'numeric', maxlength: 6, required: true, autocomplete: 'one-time-code' });
  const button = primary('Sign in');
  const form = h('form', { novalidate: true }, code.root, actions(button, secondary('Start again', () => emailSignIn(null))));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const missing = code.value() === '';
    code.error(missing ? 'Fill this in.' : undefined);
    if (missing) {
      code.input.focus();
      return;
    }
    void submitting(button, box, async () => {
      const result = await api<{ token: string; session: Who }>('POST', '/session/person/finish', { body: { email, code: code.value() } });
      token().set(result.token);
      state.who = result.session;
      await afterSignIn();
    });
  });
  show(
    app,
    heading,
    box,
    h('p', null, `If ${email} has been given access, we have just emailed it a code. If no code arrives within a few minutes, you may not have been given access yet: ask the records manager.`),
    form,
  );
}

function registerStep(): void {
  const heading = stepHeading(null, 'Register');
  const box = problemBox();
  const domain = state.config.allowedEmailDomain;
  const name = field({ label: 'Your name', required: true, autocomplete: 'name', maxlength: 200 });
  const email = field({ label: 'Your college email address', hint: `Your ${domain} address. Only ${domain} addresses can register.`, type: 'email', required: true, autocomplete: 'email' });
  const button = primary('Register');
  const form = h('form', { novalidate: true }, name.root, email.root, actions(button, secondary('Back to sign in', () => emailSignIn(null))));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const noName = name.value() === '';
    name.error(noName ? 'Fill this in.' : undefined);
    const addressGood = goodAddress(email);
    if (noName) name.input.focus();
    if (noName || !addressGood) return;
    void submitting(button, box, async () => {
      await api('POST', '/register', { body: { name: name.value(), email: email.value() } });
      registeredStep(email.value());
    });
  });
  show(
    app,
    heading,
    box,
    h('p', null, 'Registering takes three steps, and only the first is on this page.'),
    h(
      'ol',
      null,
      h('li', null, 'You give your name and your college email address here.'),
      h('li', null, 'An email asks you to confirm that the address is yours. You open the link in it.'),
      h('li', null, 'A records manager decides which departments you may send records for. You get an email when they have, and from then on you can sign in.'),
    ),
    form,
  );
}

function registeredStep(email: string): void {
  show(
    app,
    stepHeading(null, 'Check your email'),
    h('p', null, `Unless ${email} has confirmed before, an email is on its way to it, asking you to confirm the address is yours. It can take a few minutes.`),
    h(
      'div',
      { class: 'notice' },
      h('p', null, h('strong', null, 'What to look for. '), 'The email does not come from the college and does not mention the archive.'),
      h(
        'ul',
        null,
        h('li', null, 'It is from Amazon Web Services, the company whose email service the archive uses. The sender is no-reply-aws@amazon.com or no-reply-aws@verification.amazonses.com.'),
        h('li', null, 'Its subject starts "Amazon Web Services", followed by "Email Address Verification Request".'),
        h('li', null, 'Open the link in it within 24 hours. The page that opens says the address was verified. You need no account there and can close it.'),
        h('li', null, 'If it is not in your inbox, look in your junk mail.'),
      ),
    ),
    h('p', null, 'After that, a records manager decides which departments you may send records for. The archive emails you when they have, and then you can sign in here with your email address.'),
    h('p', { class: 'small' }, 'No email after 10 minutes? Register again to have it sent again. It can be sent to one address 3 times a day.'),
    actions(secondary('Back to sign in', () => emailSignIn(null))),
  );
}

async function afterSignIn(): Promise<void> {
  drawAccount();
  state.schedules = await api<Schedules>('GET', '/schedules');
  const departments = state.schedules.departments;
  const fixed = state.who?.department;
  const chosen = state.department?.name ?? fixed ?? (departments.length === 1 ? departments[0]!.name : undefined);
  if (chosen) await chooseDepartment(chosen);
  // Someone who was signed out part way carries on where they were.
  if (state.opened) sendStep();
  else if (state.line && state.year !== null && state.files.length > 0) checkStep();
  else if (!state.department && choosesDepartment(state.who, departments.length)) departmentStep();
  else seriesStep();
}

// ---- before step 1: the department, for someone who may deposit for any ---------------------

function departmentStep(): void {
  const s = state;
  const heading = stepHeading(null, 'Choose the department');
  const box = problemBox();
  const names = sortedDepartments(s.schedules!.departments.map((d) => d.name));
  const choice = field({
    label: 'Which department are these records from?',
    hint: 'You can send records for any department. The deposit records you as the sender.',
    required: true,
    value: s.department?.name ?? '',
    options: [{ value: '', label: 'Choose a department' }, ...names.map((name) => ({ value: name, label: name }))],
  });
  const button = primary('Continue');
  const form = h('form', { novalidate: true }, choice.root, actions(button));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!choice.value()) {
      choice.error('Choose a department.');
      choice.input.focus();
      return;
    }
    choice.error();
    void submitting(button, box, async () => {
      try {
        await chooseDepartment(choice.value());
      } catch (error) {
        if (signedOut(error)) return;
        throw error;
      }
      seriesStep();
    });
  });
  show(app, heading, box, form);
}

async function chooseDepartment(name: string): Promise<void> {
  const department = state.schedules!.departments.find((d) => d.name === name) ?? null;
  if (state.department?.name !== department?.name) {
    state.line = null;
    state.view = null;
    state.year = null;
  }
  state.department = department;
  state.deposited = department ? await api('GET', '/deposits/summary', { query: { department: department.name } }) : {};
  drawLabel();
}

// ---- step 1: the series -------------------------------------------------------------------

function seriesStep(): void {
  const s = state;
  const heading = stepHeading(1, 'Choose the kind of record');
  const box = problemBox();
  const list = h('div', { class: 'series-list' });
  const departments = s.schedules!.departments;

  // Someone who may deposit for any department sees which one they chose, and can change it.
  const picker =
    s.department && choosesDepartment(s.who, departments.length)
      ? h(
          'div',
          { class: 'notice' },
          h('p', null, h('strong', null, 'Department: '), s.department.name),
          actions(secondary('Choose a different department', departmentStep)),
        )
      : null;

  const filter = field({
    label: 'Filter this list',
    hint: 'Type a word or a series number, for example "invoice" or "220".',
    type: 'search',
  });
  filter.input.addEventListener('input', () => drawSeries());

  function drawSeries(): void {
    list.replaceChildren();
    filter.root.hidden = !s.department;
    if (!s.department) return;
    const words = filter.value().toLowerCase();
    const views = s.department.lines
      .map((line) => ({ line, view: describeSeries(line, s.config.currentFy, s.config.fiscalYearStartMonth, s.config.earliestYearFloor, s.deposited[line.number] ?? {}) }))
      .filter(({ view }) => !words || `${view.number} ${view.name} ${view.whatBelongs} ${view.group}`.toLowerCase().includes(words));

    const groups = new Map<string, typeof views>();
    for (const item of views) groups.set(item.view.group, [...(groups.get(item.view.group) ?? []), item]);
    for (const [group, items] of groups) {
      list.append(
        h('h3', { class: 'series-group' }, group || 'Other records'),
        h(
          'ul',
          { class: 'series' },
          items.map(({ line, view }) =>
            h(
              'li',
              null,
              view.transferable
                ? h(
                    'button',
                    { type: 'button', class: 'series__choice', onClick: () => pickSeries(line, view) },
                    h('span', { class: 'series__name' }, `${view.number} ${view.name}`),
                    h('span', { class: 'series__text' }, view.whatBelongs),
                  )
                : h(
                    'div',
                    { class: 'series__closed' },
                    h('span', { class: 'series__name' }, `${view.number} ${view.name}`),
                    h('span', { class: 'series__text' }, view.whatBelongs),
                    h('span', { class: 'series__reason' }, h('strong', null, 'Not sent to the archive. '), view.reason ?? ''),
                  ),
            ),
          ),
        ),
      );
    }
    if (views.length === 0) {
      list.append(h('p', null, words ? 'Nothing on the department\'s list matches. Try a shorter word.' : 'This department has no records on its list yet. Ask the records manager.'));
    }
    if (words) announce(`${views.length} kind${views.length === 1 ? '' : 's'} of record shown.`);
  }

  show(
    app,
    heading,
    box,
    h('p', null, `These are the kinds of record ${s.who?.department ? 'your' : 'the'} department keeps. Choose the one your files belong to. If you are not sure, ask the department's records liaison before you send anything.`),
    picker,
    filter.root,
    list,
  );
  drawSeries();
}

function pickSeries(line: DepartmentLine, view: SeriesView): void {
  if (state.line?.number !== line.number) {
    state.year = null;
    state.eventYear = null;
  }
  state.line = line;
  state.view = view;
  drawLabel();
  yearStep();
}

// ---- step 2: the year ---------------------------------------------------------------------

function readYear(text: string): number | null {
  const match = /^(?:fy)?\s*(\d{4})$/i.exec(text.trim());
  return match ? Number(match[1]) : null;
}

function yearStep(): void {
  const s = state;
  const view = s.view!;
  const { currentFy, fiscalYearStartMonth: startMonth } = s.config;
  const heading = stepHeading(2, 'Choose the year');
  const groupName = newId('year');
  const range = (fy: number) => `FY${fy} is ${yearDates(fy, startMonth)}`;
  const yearHint = `Four digits. A fiscal year is named for the year it ends in: ${range(currentFy)}.`;

  const about = h(
    'section',
    { class: 'about', 'aria-labelledby': 'about-title' },
    h('h3', { id: 'about-title' }, `${view.number} ${view.name}`),
    facts([
      ['What belongs here', view.whatBelongs],
      ['Official holder', view.officialHolder],
      ['Stays in the office', view.staysInOffice],
      ['Then', view.then],
    ]),
  );

  const radios: HTMLInputElement[] = [];
  const radio = (value: string, text: string, note?: string) => {
    const id = newId('radio');
    const input = h('input', { type: 'radio', name: groupName, id, value, checked: value === String(s.year) });
    radios.push(input);
    return h('div', { class: 'choice' }, input, h('label', { for: id }, text, note ? h('span', { class: 'choice__note' }, note) : null));
  };

  const other = field({ label: view.yearKind === 'records' ? 'Fiscal year' : view.yearQuestion, hint: yearHint, inputmode: 'numeric', maxlength: 6, required: true });
  const echo = h('p', { class: 'field__echo', 'aria-live': 'polite' });
  other.root.append(echo);
  other.input.addEventListener('input', () => {
    const fy = readYear(other.value());
    echo.textContent = fy && fy >= 1900 && fy <= currentFy ? range(fy) : '';
  });

  const listed = new Set(view.years.map((y) => String(y.fy)));
  let chooser: HTMLElement;
  let otherRadio: HTMLInputElement | null = null;
  const groupError = h('p', { class: 'field__error', id: newId('error'), hidden: true });
  if (view.yearKind === 'records' && view.years.length > 0) {
    const rows = view.years.map((y) =>
      radio(String(y.fy), `${y.label}: ${y.dates}`, y.deposited > 0 ? `Already deposited: ${y.deposited}` : undefined),
    );
    const otherRow = radio('other', 'An earlier year');
    otherRadio = radios.at(-1)!;
    const reveal = h('div', { class: 'choice__reveal', hidden: true }, other.root);
    otherRow.append(reveal);
    if (s.year !== null && !listed.has(String(s.year))) {
      otherRadio.checked = true;
      other.input.value = String(s.year);
      reveal.hidden = false;
    }
    chooser = h(
      'fieldset',
      { 'aria-describedby': groupError.id },
      h('legend', null, view.yearQuestion),
      h('p', { class: 'field__hint' }, 'These years have left the office under the schedule, so they are due to be sent now.'),
      groupError,
      rows,
      otherRow,
    );
    chooser.addEventListener('change', () => {
      reveal.hidden = !otherRadio!.checked;
    });
  } else {
    if (s.year !== null) other.input.value = String(s.year);
    chooser = h(
      'div',
      null,
      view.eventDescription
        ? h('div', { class: 'notice' }, h('p', null, h('strong', null, 'The schedule counts from an event. '), `It says: "${view.eventDescription}"`))
        : null,
      other.root,
    );
  }

  const eventField = view.needsEventYear
    ? field({
        label: 'Fiscal year of the event',
        hint: `The schedule keeps these records until some years after an event. It says: "${view.eventDescription ?? ''}". If the event has not happened yet, leave this empty.`,
        inputmode: 'numeric',
        maxlength: 6,
        value: s.eventYear !== null ? String(s.eventYear) : '',
      })
    : null;

  const form = h('form', { novalidate: true }, about, chooser, eventField?.root ?? null, actions(primary('Continue'), secondary('Back', seriesStep)));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    groupError.hidden = true;
    other.error();
    eventField?.error();
    const picked = radios.find((r) => r.checked);
    let year: number | null;
    if (radios.length > 0 && !picked) {
      groupError.hidden = false;
      groupError.textContent = 'Problem: choose a year.';
      radios[0]!.focus();
      return;
    }
    if (picked && picked.value !== 'other') {
      year = Number(picked.value);
    } else {
      year = readYear(other.value());
      if (year === null || year < 1900 || year > currentFy) {
        other.error(`Enter a fiscal year as four digits, no later than ${currentFy}.`);
        other.input.focus();
        return;
      }
    }
    let eventYear: number | null = null;
    if (eventField && eventField.value() !== '') {
      eventYear = readYear(eventField.value());
      if (eventYear === null || eventYear < 1900 || eventYear > currentFy) {
        eventField.error(`Enter a fiscal year as four digits, no later than ${currentFy}, or leave this empty.`);
        eventField.input.focus();
        return;
      }
    }
    s.year = year;
    s.eventYear = eventYear;
    drawLabel();
    detailsStep();
  });
  show(app, heading, form);
}

// ---- step 3: the details ------------------------------------------------------------------

function detailsStep(): void {
  const s = state;
  const heading = stepHeading(3, 'Describe the records');
  const title = field({
    label: 'Title',
    hint: 'A few words someone could find these records by later, for example "Paid invoices, A to M".',
    value: s.title,
    required: true,
    maxlength: 300,
  });
  const from = field({ label: 'Earliest date of the records', hint: 'Only if the records cover less than the whole year.', type: 'date', value: s.dateFrom });
  const to = field({ label: 'Latest date of the records', type: 'date', value: s.dateTo });
  const note = field({ label: 'Note for the records manager', hint: 'Anything unusual about these records.', rows: 3, value: s.note, maxlength: 2000 });
  const form = h(
    'form',
    { novalidate: true },
    h('p', null, `For FY${s.year}: ${yearDates(s.year!, s.config.fiscalYearStartMonth)}.`),
    title.root,
    from.root,
    to.root,
    note.root,
    actions(primary('Continue'), secondary('Back', yearStep)),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    title.error();
    to.error();
    s.title = title.value();
    s.dateFrom = from.value();
    s.dateTo = to.value();
    s.note = note.value();
    if (!s.title) {
      title.error('Give the records a title.');
      title.input.focus();
      return;
    }
    if (s.dateFrom && s.dateTo && s.dateFrom > s.dateTo) {
      to.error('The latest date is before the earliest date.');
      to.input.focus();
      return;
    }
    filesStep();
  });
  show(app, heading, form);
}

// ---- step 4: the files --------------------------------------------------------------------

function fileProblems(): string[] {
  const { config, files } = state;
  const problems: string[] = [];
  // Two files may share a name: each is kept under its own record number.
  for (const file of files) {
    if (file.size === 0) problems.push(`"${file.name}" is empty. Remove it.`);
    if (file.size > config.maxFileBytes) problems.push(`"${file.name}" is ${formatBytes(file.size)}. The largest file allowed is ${formatBytes(config.maxFileBytes)}.`);
  }
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (files.length > config.maxFiles) problems.push(`A deposit can hold at most ${config.maxFiles} files. You have ${files.length}. Put them in a zip file, or make more than one deposit.`);
  if (total > config.maxDepositBytes) problems.push(`The files are ${formatBytes(total)} together. The most allowed in one deposit is ${formatBytes(config.maxDepositBytes)}. Make more than one deposit.`);
  return problems;
}

function filesStep(): void {
  const s = state;
  const heading = stepHeading(4, 'Add the files');
  const box = problemBox();
  const picker = field({
    label: 'Files to send',
    hint: `Choose files, or drag them onto this box. Up to ${s.config.maxFiles} files, ${formatBytes(s.config.maxFileBytes)} each, ${formatBytes(s.config.maxDepositBytes)} in all.`,
    type: 'file',
    multiple: true,
  });
  picker.root.classList.add('drop');
  const list = h('div', { class: 'files' });

  const add = (more: Iterable<File>) => {
    const have = new Set(s.files.map((f) => `${f.name}/${f.size}/${f.lastModified}`));
    let added = 0;
    for (const file of more) {
      const key = `${file.name}/${file.size}/${file.lastModified}`;
      if (have.has(key)) continue;
      have.add(key);
      s.files.push(file);
      added++;
    }
    draw();
    announce(`${added} file${added === 1 ? '' : 's'} added. ${s.files.length} in all.`);
  };

  const draw = () => {
    drawLabel();
    box.hidden = true;
    const total = s.files.reduce((sum, f) => sum + f.size, 0);
    fill(
      list,
      h('h3', null, s.files.length === 0 ? 'No files added yet' : `${s.files.length} file${s.files.length === 1 ? '' : 's'}, ${formatBytes(total)}`),
      h(
        'ul',
        { class: 'file-list' },
        s.files.map((file, i) =>
          h(
            'li',
            null,
            h('span', { class: 'file-list__name' }, file.name),
            h('span', { class: 'file-list__size' }, formatBytes(file.size)),
            h(
              'button',
              {
                type: 'button',
                class: 'button button--quiet button--small',
                onClick: () => {
                  s.files.splice(i, 1);
                  draw();
                  announce(`${file.name} removed.`);
                  (list.querySelector('button') ?? picker.input).focus();
                },
              },
              'Remove',
              h('span', { class: 'visually-hidden' }, ` ${file.name}`),
            ),
          ),
        ),
      ),
      manySmallFiles(s.files)
        ? h('div', { class: 'notice' }, h('p', null, h('strong', null, 'Many small files. '), 'Each file stored has a fixed cost, so many small files cost more than one large one. If you can, put them in one zip file and send that instead.'))
        : null,
    );
  };

  picker.input.addEventListener('change', () => {
    add((picker.input as HTMLInputElement).files ?? []);
    picker.input.value = '';
  });
  picker.root.addEventListener('dragover', (event) => {
    event.preventDefault();
    picker.root.classList.add('drop--over');
  });
  picker.root.addEventListener('dragleave', () => picker.root.classList.remove('drop--over'));
  picker.root.addEventListener('drop', (event) => {
    event.preventDefault();
    picker.root.classList.remove('drop--over');
    add(event.dataTransfer?.files ?? []);
  });

  const form = h('form', { novalidate: true }, picker.root, list, actions(primary('Continue'), secondary('Back', detailsStep)));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const problems = s.files.length === 0 ? ['Add at least one file.'] : fileProblems();
    if (problems.length > 0) {
      box.hidden = false;
      box.replaceChildren(h('p', null, h('strong', null, 'There is a problem.')), h('ul', null, problems.map((p) => h('li', null, p))));
      box.focus();
      return;
    }
    checkStep();
  });
  show(app, heading, box, form);
  draw();
}

// ---- step 5: check and send -----------------------------------------------------------------

function checkStep(): void {
  const s = state;
  const line = s.line!;
  const year = s.year!;
  const { fiscalYearStartMonth: startMonth, currentFy } = s.config;
  const heading = stepHeading(5, 'Check and send');
  const total = s.files.reduce((sum, f) => sum + f.size, 0);
  const early = earlyNote(line, year, currentFy, startMonth);
  const kind = s.view!.yearKind;

  const form = h(
    'form',
    { novalidate: true },
    facts([
      ['Record numbers', `${partialStem(line.number, year)}, then the date sent and a running number: one for each file`],
      ['Department', s.department!.name],
      ['Series', `${line.number} ${line.name}`],
      [kind === 'event' ? 'Year of the event' : 'Year of the records', `FY${year}: ${yearDates(year, startMonth)}`],
      ['Title', s.title],
      ['Dates of the records', s.dateFrom || s.dateTo ? `${s.dateFrom || 'not given'} to ${s.dateTo || 'not given'}` : null],
      ['Note', s.note || null],
      ['Files', `${s.files.length}, ${formatBytes(total)} in all`],
      ['What happens to them', dispositionSummary(line, { year, yearKind: kind, eventYear: s.eventYear ?? undefined }, startMonth)],
      ['Sent by', `${s.who!.name}, ${s.who!.email}`],
    ]),
    early ? h('div', { class: 'notice' }, h('p', null, early)) : null,
    h(
      'div',
      { class: 'notice notice--warning' },
      h('p', null, h('strong', null, 'Check before you send. '), 'Archive storage is slow and costly to undo. Once files are sent, you cannot change or remove them, and getting them back takes a day or two and has to be asked for. Keep this tab open until sending has finished.'),
    ),
    actions(primary('Send to the archive'), secondary('Back', filesStep)),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    sendStep();
  });
  show(app, heading, form);
}

// ---- sending ----------------------------------------------------------------------------

window.addEventListener('beforeunload', (event) => {
  if (state?.sending) event.preventDefault();
});

function sendStep(): void {
  const s = state;
  const heading = stepHeading(null, 'Sending your files');
  const box = problemBox();
  const overall = h('p', { class: 'sending__overall' });
  const rows = s.files.map((file) => {
    const id = newId('file');
    const bar = h('progress', { max: String(Math.max(file.size, 1)), value: '0', 'aria-labelledby': id });
    const status = h('span', { class: 'sending__status' }, 'Waiting');
    return { file, bar, status, row: h('li', null, h('span', { class: 'file-list__name', id }, file.name), bar, status) };
  });
  const retry = h('button', { type: 'button', class: 'button', hidden: true, onClick: () => void run() }, 'Try again');
  show(
    app,
    heading,
    h('p', null, 'Keep this tab open. Large files can take a long time. You can use other tabs and programs while you wait.'),
    box,
    overall,
    h('ul', { class: 'file-list file-list--sending' }, rows.map((r) => r.row)),
    actions(retry),
  );

  async function run(): Promise<void> {
    retry.hidden = true;
    box.hidden = true;
    s.sending = true;
    try {
      if (!s.opened) {
        overall.textContent = 'Getting ready…';
        s.opened = await api<Opened>('POST', '/deposits', {
          body: {
            department: s.department!.name,
            series: s.line!.number,
            year: s.year,
            yearKind: s.view!.yearKind,
            ...(s.eventYear !== null ? { eventYear: s.eventYear } : {}),
            title: s.title,
            ...(s.dateFrom ? { dateFrom: s.dateFrom } : {}),
            ...(s.dateTo ? { dateTo: s.dateTo } : {}),
            ...(s.note ? { note: s.note } : {}),
            files: s.files.map((f) => ({ name: f.name, size: f.size })),
          },
        });
      }
      const opened = s.opened;
      for (const [i, entry] of opened.files.entries()) {
        const { file, bar, status } = rows[i]!;
        if (s.sent.has(entry.fileId)) {
          bar.value = bar.max;
          status.textContent = 'Sent';
          continue;
        }
        overall.textContent = `Sending file ${i + 1} of ${rows.length}.`;
        status.textContent = 'Sending';
        const base = `/deposits/${opened.depositId}/files/${entry.fileId}`;
        const result = await uploadFile(file, {
          partSize: opened.partSize,
          retries: 4,
          getUrls: async (parts, checksums) => (await api<{ urls: Record<number, string> }>('POST', `${base}/parts`, { body: { parts, checksums } })).urls,
          put: putPart,
          onProgress: (sentBytes) => {
            bar.value = sentBytes;
            status.textContent = `Sending, ${Math.floor((sentBytes / Math.max(file.size, 1)) * 100)}%`;
          },
        });
        await api('POST', `${base}/complete`, { body: result });
        s.sent.add(entry.fileId);
        bar.value = bar.max;
        status.textContent = 'Sent';
        announce(`${file.name} sent. ${s.sent.size} of ${rows.length} done.`);
      }
      overall.textContent = 'Finishing…';
      const done = await api<Completed>('POST', `/deposits/${opened.depositId}/complete`);
      s.sending = false;
      doneStep(done);
    } catch (error) {
      s.sending = false;
      if (signedOut(error)) return;
      overall.textContent = `Stopped. ${s.sent.size} of ${rows.length} files sent.`;
      for (const r of rows) if (r.status.textContent?.startsWith('Sending')) r.status.textContent = 'Not sent';
      retry.hidden = false;
      showProblem(box, `${(error as Error).message} The files already sent are safe. Choose "Try again" to send the rest.`);
    }
  }
  void run();
}

function doneStep(done: Completed): void {
  const s = state;
  const heading = stepHeading(null, 'Your records are in the archive');
  const count = done.files.length;
  const email = s.who!.email;
  const copied = h('span', { class: 'small', role: 'status' });
  const listing = done.files.map((f) => `${f.recordNumber}  ${f.name}`).join('\n');
  const again = () => {
    const { config, who, schedules, department, deposited } = s;
    state = { ...fresh(config, who), schedules, department, deposited };
    void chooseDepartment(department!.name).then(seriesStep, seriesStep);
  };
  state.files = [];
  drawLabel();
  show(
    app,
    heading,
    h(
      'p',
      null,
      `${count} file${count === 1 ? ' was' : 's were'} sent. ${count === 1 ? 'This is its record number' : 'Each has its own record number'}. Anyone who needs a file back will ask the records manager for it by its number.`,
    ),
    h(
      'ul',
      { class: 'done-numbers', 'aria-label': 'Record numbers of the files sent' },
      done.files.map((f) => h('li', null, h('span', { class: 'record-number' }, f.recordNumber), h('span', { class: 'done-numbers__name' }, f.name))),
    ),
    h(
      'p',
      null,
      done.noticeSent
        ? `We sent the record numbers to ${email}, ${s.who!.department ? 'your' : 'the'} department's records liaison and the records manager. You do not need to do anything else.`
        : 'We could not send the email with these record numbers. Copy them now, or write them down, and tell the records manager.',
    ),
    actions(
      h(
        'button',
        {
          type: 'button',
          class: 'button button--quiet',
          onClick: () => {
            void navigator.clipboard?.writeText(listing).then(
              () => (copied.textContent = 'Copied.'),
              () => (copied.textContent = 'Could not copy. Select the numbers and copy them yourself.'),
            );
          },
        },
        count === 1 ? 'Copy the record number' : 'Copy the record numbers',
      ),
      h('button', { type: 'button', class: 'button', onClick: again }, 'Send more records'),
    ),
    copied,
  );
}

// ---- start --------------------------------------------------------------------------------

async function main(): Promise<void> {
  try {
    // Signed out in another tab: this tab is signed out too, so the deposit cannot go on, and
    // the page should not ask whether to leave while it reloads. Runs before start()'s reload.
    token().onSignedOut(() => {
      if (state) state.sending = false;
    });
    const { config, who, message } = await start();
    state = fresh(config, who);
    drawAccount();
    if (!who) {
      signInStep(message);
      return;
    }
    await afterSignIn();
  } catch (error) {
    app.replaceChildren(
      h('div', { class: 'notice notice--problem', role: 'alert' }, h('p', null, h('strong', null, 'This page could not start. '), (error as Error).message), h('p', null, 'Reload the page to try again.')),
    );
  }
}

void main();
