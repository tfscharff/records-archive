// npm run check:a11y
//
// Builds the page, serves it against the in-memory service with the sample college, and
// walks the staff flow and the records manager page in a real browser, running axe-core
// on every state: light and dark, 375 and 1280 pixels wide. Fails on any violation, any
// error in the browser console (which includes anything the content security policy
// blocks) and any sideways scrolling. Nothing here talks to AWS.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { buildWeb, loadDevServer } from './lib.mjs';

const require = createRequire(import.meta.url);
const axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag2aaa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
const SETTINGS = [
  { scheme: 'light', width: 375 },
  { scheme: 'light', width: 1280 },
  { scheme: 'dark', width: 375 },
  { scheme: 'dark', width: 1280 },
];

const problems = [];
let states = 0;
// Requests the walk expects the service to refuse with a 400; the browser logs each as an error.
let expectedRefusals = 0;

async function audit(page, setting, name) {
  states++;
  const where = `${name} [${setting.scheme}, ${setting.width}px]`;
  await page.evaluate(() => document.querySelectorAll('details').forEach((d) => (d.open = true)));
  if (!(await page.evaluate(() => typeof window.axe === 'object'))) await page.evaluate(axeSource);
  const result = await page.evaluate(
    (tags) => window.axe.run(document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations'] }),
    TAGS,
  );
  for (const violation of result.violations) {
    for (const node of violation.nodes) {
      problems.push(`${where}: ${violation.id} (${violation.help}) at ${node.target.join(' ')}\n    ${node.failureSummary?.replace(/\n/g, '\n    ')}`);
    }
  }
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (sideways > 0) problems.push(`${where}: the page scrolls sideways by ${sideways}px`);
}

const heading = (page, text) => page.getByRole('heading', { level: 2, name: text }).waitFor();

/** The address the walk registers in one setting. Each setting has its own, since the server is shared. */
const newcomerOf = (setting) => `newcomer-${setting.scheme}-${setting.width}@example.edu`;

/**
 * Registering, and signing in with an emailed code, as far as someone with no role gets:
 * the local server has self-registration on, so the staff page opens on this.
 */
async function registerWalk(page, server, setting) {
  const newcomer = newcomerOf(setting);
  const email = page.getByLabel('Your college email address');
  await page.goto(`${server.url}/`);
  await heading(page, 'Sign in');
  await audit(page, setting, 'staff: sign in with a code');
  await page.getByRole('button', { name: 'Email me a sign-in code' }).click();
  await page.getByText('Problem: Fill this in.').waitFor();
  await audit(page, setting, 'staff: sign in with a code, with an error');

  await page.getByRole('button', { name: 'Register', exact: true }).click();
  await heading(page, 'Register');
  await audit(page, setting, 'staff: register');
  await page.getByRole('button', { name: 'Register', exact: true }).click();
  await page.getByText('Problem: Fill this in.').first().waitFor();
  await audit(page, setting, 'staff: register with errors');
  await page.getByLabel('Your name').fill('Nora Newcomer');
  // An address outside the college's domain is refused in words, before anything is sent.
  await email.fill('nora@elsewhere.example');
  await page.getByRole('button', { name: 'Register', exact: true }).click();
  await page.getByText('Problem: Use your example.edu email address.').waitFor();
  await audit(page, setting, 'staff: register from outside the college email domain');
  await email.fill(newcomer);
  await page.getByRole('button', { name: 'Register', exact: true }).click();
  await heading(page, 'Check your email');
  if ((await page.getByText('no-reply-aws@amazon.com').count()) === 0) problems.push('staff: register: the page does not say who the confirmation email is from');
  await audit(page, setting, 'staff: registered, check your email');
  if (!server.deps.mailCheck.asked.some((a) => a.address === newcomer)) problems.push('staff: register: no confirmation link was asked for');
  await page.getByRole('button', { name: 'Back to sign in' }).click();
  await heading(page, 'Sign in');

  // Someone with no role yet is taken to the same next step as anyone, and no code gets them in.
  await email.fill(newcomer);
  await page.getByRole('button', { name: 'Email me a sign-in code' }).click();
  await heading(page, 'Enter the code we emailed you');
  await audit(page, setting, 'staff: enter the code');
  await page.getByLabel('Sign-in code').fill('000000');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('alert').getByText('There is a problem.').waitFor();
  await audit(page, setting, 'staff: code refused');
  await page.getByRole('button', { name: 'Start again' }).click();
  await heading(page, 'Sign in');
}

/**
 * The records manager's list of people: the newcomer waiting, then confirmed (on the local
 * server, sending the link again counts as confirming), then given a role for two departments.
 */
async function peopleWalk(page, setting) {
  const newcomer = newcomerOf(setting);
  await page.getByRole('navigation', { name: 'Parts of this page' }).getByRole('button', { name: 'People', exact: true }).click();
  await heading(page, 'People');
  await page.getByRole('button', { name: `Send the link again to ${newcomer}` }).waitFor();
  await audit(page, setting, 'manager: people, with someone waiting');
  await page.getByRole('button', { name: `Send the link again to ${newcomer}` }).click();
  const card = page.locator('.card', { hasText: newcomer });
  await card.getByText('Confirmed: they opened the link.').waitFor();
  if (!(await page.evaluate(() => document.activeElement?.id === 'people-title'))) problems.push('manager: people: focus did not go to the list after a change');

  await card.locator('summary').click();
  await card.getByLabel('What they may do').selectOption('some');
  await card.getByRole('button', { name: /^Save/ }).click();
  await card.getByText('Problem: tick at least one department.').waitFor();
  await audit(page, setting, 'manager: people, a role with an error');
  await card.getByLabel('Business Office').check();
  await card.getByLabel('Student Life').check();
  await card.getByRole('button', { name: /^Save/ }).click();
  await card.getByText('Can send records for Business Office, Student Life.').waitFor();
  await audit(page, setting, 'manager: people, a role given');
}

/** The newcomer, now with a role for two departments, signs in with an emailed code and chooses between them. */
async function depositorWalk(page, server, setting) {
  const newcomer = newcomerOf(setting);
  await page.getByLabel('Your college email address').fill(newcomer);
  const mailsBefore = server.deps.mailer.sent.length;
  await page.getByRole('button', { name: 'Email me a sign-in code' }).click();
  await heading(page, 'Enter the code we emailed you');
  const mail = server.deps.mailer.sent[mailsBefore];
  await page.getByLabel('Sign-in code').fill(/\b(\d{6})\b/.exec(mail?.text ?? '')?.[1] ?? '');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await heading(page, 'Choose the department');
  const choices = await page.getByLabel('Which department are these records from?').locator('option').allTextContents();
  if (choices.join('|') !== 'Choose a department|Business Office|Student Life') problems.push(`staff (depositor): offered the wrong departments: ${choices.join(', ')}`);
  await audit(page, setting, 'staff (depositor): choose the department');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await heading(page, 'Sign in');
}

async function staffFlow(page, server, dev, setting) {
  await registerWalk(page, server, setting);

  // Before any schedules are loaded there are no departments, and no passcode form.
  await page.route('**/api/departments', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ departments: [] }) }),
  );
  await page.getByRole('button', { name: 'Use a department passcode' }).click();
  await heading(page, 'The archive is not set up yet');
  await audit(page, setting, 'staff: not set up yet');
  await page.unroute('**/api/departments');

  const department = page.getByLabel('Department', { exact: true });
  // A link that names a department in other capitals still chooses it.
  await page.goto(`${server.url}/?department=%20business%20office`);
  await department.waitFor();
  if ((await department.inputValue()) !== 'Business Office') problems.push('staff: sign in: the link did not choose Business Office');

  // A link that names no department chooses nothing.
  await page.goto(`${server.url}/?department=No%20Such%20Office`);
  await department.waitFor();
  if ((await department.inputValue()) !== '') problems.push('staff: sign in: a link to an unknown department chose one');
  await audit(page, setting, 'staff: sign in');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByText('Problem: Choose your department.').waitFor();
  await page.getByText('Problem: Fill this in.').first().waitFor();
  await audit(page, setting, 'staff: sign in with errors');
  await department.selectOption('Business Office');

  await page.getByLabel('Department passcode').fill('not-the-passcode');
  await page.getByLabel('Your name').fill('Sam Sample');
  // The college's email domain is named in the hint and checked before anything is sent.
  if ((await page.getByText('Your example.edu address.').count()) === 0) problems.push('staff: sign in: the hint does not name the college email domain');
  await page.getByLabel('Your college email address').fill('sam@example.edu.elsewhere.example');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByText('Problem: Use your example.edu email address.').waitFor();
  await audit(page, setting, 'staff: sign in from outside the college email domain');
  await page.getByLabel('Your college email address').fill('sam@example.edu');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('alert').getByText('There is a problem.').waitFor();
  await audit(page, setting, 'staff: sign in refused');

  await page.getByLabel('Department passcode').fill(dev.DEV_DEPARTMENT_PASSCODE);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await heading(page, /Choose the kind of record/);
  await audit(page, setting, 'staff: choose the kind of record');
  await page.getByLabel('Filter this list').fill('invoice');
  await audit(page, setting, 'staff: list filtered');
  await page.getByLabel('Filter this list').fill('');

  // An event-based series first, then back for a year-based one.
  await page.getByRole('button', { name: /220-03 Grant Files/ }).click();
  await heading(page, /Choose the year/);
  await audit(page, setting, 'staff: year of an event');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByText(/Problem: Enter a fiscal year/).waitFor();
  await audit(page, setting, 'staff: year of an event with an error');
  await page.getByRole('button', { name: 'Back' }).click();

  await page.getByRole('button', { name: /220-01 Invoices and Payments/ }).click();
  await heading(page, /Choose the year/);
  await audit(page, setting, 'staff: choose the year');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByText('Problem: choose a year.').waitFor();
  await page.getByLabel('An earlier year').check();
  await audit(page, setting, 'staff: an earlier year');
  await page.getByRole('radio').first().check();
  await page.getByRole('button', { name: 'Continue' }).click();

  await heading(page, /Describe the records/);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByText('Problem: Give the records a title.').waitFor();
  await audit(page, setting, 'staff: describe the records with an error');
  await page.getByLabel('Title').fill('Paid invoices, checked by the accessibility run');
  await page.getByLabel(/Note for the records manager/).fill('Made by the automatic check.');
  await page.getByRole('button', { name: 'Continue' }).click();

  await heading(page, /Add the files/);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByText('Add at least one file.').waitFor();
  await audit(page, setting, 'staff: add the files with an error');
  const small = Array.from({ length: 22 }, (_, i) => ({ name: `page ${i + 1}.txt`, mimeType: 'text/plain', buffer: Buffer.from(`page ${i + 1}`) }));
  await page.getByLabel('Files to send').setInputFiles([{ name: 'invoices.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(300_000, 7) }, ...small]);
  await page.getByRole('heading', { name: /23 files/ }).waitFor();
  await audit(page, setting, 'staff: files added');
  await page.getByRole('button', { name: 'Continue' }).click();

  await heading(page, /Check and send/);
  await audit(page, setting, 'staff: check and send');

  // Hold the first part back so the sending screen can be checked while it is showing.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let first = true;
  await page.route('**/__store/part*', async (route) => {
    if (first) {
      first = false;
      await held;
    }
    await route.continue();
  });
  await page.getByRole('button', { name: 'Send to the archive' }).click();
  await heading(page, 'Sending your files');
  await page.getByText('Sending file 1 of 23.').waitFor();
  await audit(page, setting, 'staff: sending');
  release();
  await heading(page, 'Your records are in the archive');
  await audit(page, setting, 'staff: done');
  const numbers = await page.locator('.done-numbers .record-number').allTextContents();
  if (numbers.length !== 23 || !numbers.every((n) => /^220\.01\.\d{4}\.\d{9,}$/.test(n)) || new Set(numbers).size !== 23) {
    problems.push(`staff: done: expected 23 different record numbers, got ${JSON.stringify(numbers.slice(0, 3))}${numbers.length > 3 ? '…' : ''} (${numbers.length})`);
  }
  await page.unroute('**/__store/part*');
}

/** "Get all of these back": the confirm step, the too-big refusal, then a group on its way back. */
async function getAllBack(page, server, setting) {
  const nav = (name) => page.getByRole('navigation', { name: 'Parts of this page' }).getByRole('button', { name, exact: true }).click();
  await nav('Find deposits');
  await heading(page, 'Find deposits');
  await page.getByLabel('Record number').fill('220.01');
  await page.getByRole('button', { name: 'Find', exact: true }).click();
  const start = page.getByRole('button', { name: /^Get all of these back/ });
  await start.click();
  await page.getByRole('heading', { level: 4, name: /Get all of these back: Series 220\.01/ }).waitFor();
  if ((await page.evaluate(() => document.activeElement?.id)) !== 'bulk-confirm-title') problems.push('manager: get all back: focus did not move to the confirm step');
  if ((await page.locator('#bulk-confirm').getByText(/void deposit/).count()) === 0) problems.push('manager: get all back: the void deposit is not said to be left out');
  await audit(page, setting, 'manager: get all back, confirm step');
  await page.locator('#bulk-confirm').getByRole('button', { name: 'Cancel' }).click();
  if (!/Get all of these back/.test((await page.evaluate(() => document.activeElement?.textContent)) ?? '')) problems.push('manager: get all back: focus did not return to the button after Cancel');

  // A search over the limit is refused in words, before anything is asked for.
  await page.route('**/api/admin/retrievals/plan*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        name: 'Series 220.01',
        deposits: 900,
        files: 4100,
        bytes: 9e11,
        leftOut: { void: { deposits: 0, files: 0 }, incomplete: { deposits: 0, files: 0 }, alreadyAsked: { files: 0, bytes: 0 } },
        onHold: 0,
        limits: { files: 2000, bytes: 2e11 },
        tooBig: 'This search finds 4100 files, 838 GB in all, to get back. One request can ask for at most 2000 files and 186 GB. Narrow the search, for example to one series and year such as 220.01.2025, and ask for each part in turn.',
      }),
    }),
  );
  await start.click();
  await page.getByText('Too much for one request.').waitFor();
  await audit(page, setting, 'manager: get all back, too big');
  await page.locator('#bulk-confirm').getByRole('button', { name: 'Cancel' }).click();
  await page.unroute('**/api/admin/retrievals/plan*');

  // Bring back what earlier steps asked for, so the next file to come back is one of the group's.
  await server.bringBack();
  await start.click();
  await page.locator('#bulk-confirm').getByLabel('How fast').selectOption('Standard');
  await page.getByRole('button', { name: /^Ask for all/ }).click();
  await heading(page, 'Get records back');
  const group = page.locator('.cards > li').first();
  await group.getByText(/Being brought back: 0 of \d+ files ready\./).waitFor();
  await audit(page, setting, 'manager: asked for all of a series');

  // Progress is updated in place and read out politely.
  const check = page.getByRole('button', { name: 'Check for progress now' });
  // The local server runs the group's job straight after it is written; wait for it to ask.
  for (let i = 0; i < 50 && (await server.bringBack(1)) === 0; i++) await page.waitForTimeout(100);
  await check.click();
  await group.getByText(/Being brought back: 1 of \d+ files ready\./).waitFor();
  if ((await group.locator('[aria-live="polite"]', { hasText: /1 of \d+ files ready/ }).count()) === 0) problems.push('manager: get all back: the progress is not in a polite live region');
  await audit(page, setting, 'manager: a group part way back');

  await server.bringBack();
  await check.click();
  await group.getByText(/Ready: all \d+ files\./).waitFor();
  // The page opened at this group shows its deposits already.
  if (!(await group.locator('details').evaluate((d) => d.open))) problems.push('manager: get all back: the group asked for is not shown open');
  await group.getByRole('button', { name: /Show download links/ }).first().click();
  await group.getByRole('link', { name: /^Download / }).first().waitFor();
  await audit(page, setting, 'manager: a group back, with download links');
}

/**
 * Records managers: the only-one warning, adding a manager while email is in the sandbox
 * (waiting for the link), sending the link again, a notice-only address, and removing both,
 * so the list ends as it began for the next setting.
 */
async function managersWalk(page, setting) {
  await page.getByRole('button', { name: 'Records managers', exact: true }).click();
  await heading(page, 'Records managers');
  await page.getByText('You are the only records manager').waitFor();
  await audit(page, setting, 'manager: records managers, only one');

  expectedRefusals++;
  await page.getByLabel('Add a records manager').fill('someone@elsewhere.example');
  await page.getByRole('button', { name: 'Add this records manager' }).click();
  await page.getByRole('alert').getByText('A records manager must use an email address at example.edu.').waitFor();
  await audit(page, setting, 'manager: records managers, outside the domain');

  const second = `second-${setting.scheme}-${setting.width}@example.edu`;
  await page.getByLabel('Add a records manager').fill(second);
  await page.getByRole('button', { name: 'Add this records manager' }).click();
  await page.getByText('Waiting for them to confirm the link AWS emailed them').first().waitFor();
  if (!(await page.evaluate(() => document.activeElement?.id === 'managers-title'))) problems.push('manager: records managers: focus did not go to the list after adding');
  await audit(page, setting, 'manager: records managers, waiting for the link');
  await page.getByRole('button', { name: `Send the link again to ${second}` }).click();
  await page.getByRole('button', { name: `Send the link again to ${second}` }).waitFor({ state: 'detached' });

  await page.getByLabel('Also send deposit notices to').fill('auditor@elsewhere.example');
  await page.getByRole('button', { name: 'Add this address' }).click();
  await page.getByRole('heading', { level: 4, name: 'auditor@elsewhere.example' }).waitFor();
  await audit(page, setting, 'manager: records managers, two managers and a notice address');
  if ((await page.getByRole('button', { name: /^Remove records@/ }).count()) > 0) problems.push('manager: records managers: you can remove yourself');

  await page.getByRole('button', { name: 'Remove auditor@elsewhere.example' }).click();
  await page.getByRole('heading', { level: 4, name: 'auditor@elsewhere.example' }).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: `Remove ${second}` }).click();
  await page.getByText('You are the only records manager').waitFor();
}

async function managerFlow(page, server, dev, setting) {
  await page.goto(`${server.url}/admin.html`);
  await heading(page, 'Sign in');
  await audit(page, setting, 'manager: sign in');
  await page.getByLabel('Your name').fill('Robin Example');
  await page.getByLabel('Your email address').fill('records@elsewhere.example');
  await page.getByLabel('Records manager passcode').fill(dev.DEV_MANAGER_PASSCODE);
  await page.getByRole('button', { name: 'Email me a sign-in code' }).click();
  await page.getByText('Problem: Use your example.edu email address.').waitFor();
  await audit(page, setting, 'manager: sign in from outside the college email domain');
  await page.getByLabel('Your email address').fill(dev.DEV_MANAGER_EMAIL);
  await page.getByLabel('Records manager passcode').fill(dev.DEV_MANAGER_PASSCODE);
  const mailsBefore = server.deps.mailer.sent.length;
  await page.getByRole('button', { name: 'Email me a sign-in code' }).click();
  await heading(page, 'Enter the code we emailed you');
  await audit(page, setting, 'manager: enter the code');
  const mail = server.deps.mailer.sent[mailsBefore];
  await page.getByLabel('Sign-in code').fill(/\b(\d{6})\b/.exec(mail.text)[1]);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  await heading(page, 'Find deposits');
  await audit(page, setting, 'manager: find');
  await page.getByRole('button', { name: 'Find', exact: true }).click();
  await page.getByRole('heading', { level: 3, name: 'Results' }).waitFor();
  await audit(page, setting, 'manager: find results (with a deposit made before record numbers)');
  if ((await page.getByText('rec-100-06-fy2018').count()) === 0) problems.push('manager: find: the deposit made before record numbers is not listed under its old code');

  // A whole record number, pasted with spaces round it, finds its deposit and marks the file.
  const wanted = (await page.locator('.file-list .record-number').first().textContent()) ?? '';
  await page.getByLabel('Record number').fill(`  ${wanted} `);
  await page.getByRole('button', { name: 'Find', exact: true }).click();
  await page.getByText('The one you looked for').waitFor();
  await audit(page, setting, 'manager: found by a whole record number');
  if ((await page.locator('.cards > li').count()) !== 1) problems.push('manager: find: a whole record number did not find exactly one deposit');
  await page.getByLabel('Record number').fill('');

  const section = async (name, title, ready) => {
    await page.getByRole('navigation', { name: 'Parts of this page' }).getByRole('button', { name, exact: true }).click();
    await heading(page, title);
    if (ready) await ready();
    await audit(page, setting, `manager: ${title.toLowerCase()}`);
  };
  await section('Come due', 'Come due', () => page.locator('.card').first().waitFor());
  await section('Holds', 'Holds', () => page.getByRole('heading', { name: 'Holds in force' }).waitFor());
  await page.getByRole('button', { name: 'Place the hold' }).click();
  await page.getByText('Problem: Fill this in.').first().waitFor();
  await audit(page, setting, 'manager: holds with errors');
  await page.getByLabel('Hold everything in').selectOption('department');
  await page.getByLabel('Which department').waitFor();
  await page.getByRole('button', { name: 'Place the hold' }).click();
  await page.getByText('Problem: Choose one from the list.').waitFor();
  await audit(page, setting, 'manager: hold on a department, with errors');
  await section('Get records back', 'Get records back', () => page.locator('.card').first().waitFor());
  await page.getByRole('button', { name: /Show download links/ }).first().click();
  await page.getByRole('link', { name: /^Download / }).first().waitFor();
  await audit(page, setting, 'manager: download links');
  await page.getByRole('button', { name: 'Ask for this file' }).click();
  await page.getByText('Problem: Fill this in.').waitFor();
  await audit(page, setting, 'manager: ask for one file, with errors');
  await page.getByLabel('Record number of one file').fill('220.01.2025');
  expectedRefusals++;
  await page.getByRole('button', { name: 'Ask for this file' }).click();
  await page.getByRole('alert').getByText(/not the record number of one file/).waitFor();
  await audit(page, setting, 'manager: ask for one file, refused');
  await page.getByLabel('Record number of one file').fill(wanted);
  await page.getByRole('button', { name: 'Ask for this file' }).click();
  await page.locator('.card .card__code', { hasText: wanted }).first().waitFor();
  await audit(page, setting, 'manager: asked for one file');
  await getAllBack(page, server, setting);
  await section('Schedules', 'Schedules');
  // Load the schedules in use again, to see what the page says after a load.
  const inUse = JSON.stringify(await server.deps.schedules());
  await page.getByLabel('Schedules file').setInputFiles({ name: 'sample.schedules.json', mimeType: 'application/json', buffer: Buffer.from(inUse) });
  await page.getByRole('button', { name: 'Check and load this file' }).click();
  await page.getByRole('heading', { level: 3, name: 'Loaded. This file is now in use.' }).waitFor();
  if ((await page.getByText('Department lines loaded').count()) === 0) problems.push('manager: schedules: the numbers loaded are not shown');
  await audit(page, setting, 'manager: schedules loaded');
  await section('Passcodes', 'Passcodes');
  await peopleWalk(page, setting);
  await managersWalk(page, setting);
  await section('Export', 'Export');

  // The records manager carries their session to the staff page and deposits for any department.
  await page.getByRole('link', { name: 'Staff page' }).click();
  await heading(page, 'Choose the department');
  await audit(page, setting, 'staff (records manager): choose the department');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByText('Problem: Choose a department.').waitFor();
  await audit(page, setting, 'staff (records manager): choose the department with an error');
  await page.getByLabel('Which department are these records from?').selectOption('Student Life');
  await page.getByRole('button', { name: 'Continue' }).click();
  await heading(page, /Choose the kind of record/);
  await page.getByText('Department: Student Life').waitFor();
  await audit(page, setting, 'staff (records manager): choose the kind of record');
  await page.getByRole('button', { name: 'Choose a different department' }).click();
  await heading(page, 'Choose the department');

  // A new tab of the same browser shares the sign-in; signing out in it signs out every tab.
  const other = await page.context().newPage();
  other.setDefaultTimeout(15_000);
  await other.goto(`${server.url}/admin.html`);
  await heading(other, 'Find deposits');
  await other.getByRole('button', { name: 'Sign out' }).click();
  await heading(other, 'Sign in');
  await heading(page, 'Sign in');
  await audit(page, setting, 'staff: signed out from another tab');
  await other.close();
  await depositorWalk(page, server, setting);
}

await buildWeb();
const dev = await loadDevServer();
const server = await dev.startDevServer();
const browser = await chromium.launch();
try {
  for (const setting of SETTINGS) {
    const context = await browser.newContext({
      colorScheme: setting.scheme,
      viewport: { width: setting.width, height: 900 },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const where = `[${setting.scheme}, ${setting.width}px]`;
    page.on('pageerror', (error) => problems.push(`${where}: error in the page: ${error.message}`));
    page.on('console', (message) => {
      // A refused sign-in is part of the walk; the browser logs its 401 as an error. So is each
      // refusal the walk asks for on purpose, counted in expectedRefusals.
      if (message.type() !== 'error' || /status of 401/.test(message.text())) return;
      if (/status of 400/.test(message.text()) && expectedRefusals > 0) {
        expectedRefusals--;
        return;
      }
      problems.push(`${where}: console error: ${message.text()}`);
    });
    try {
      await staffFlow(page, server, dev, setting);
      await managerFlow(page, server, dev, setting);
    } catch (error) {
      problems.push(`${where}: the walk stopped: ${error.message.split('\n').slice(0, 4).join(' | ')}`);
    }
    await context.close();
  }
} finally {
  await browser.close();
  await server.close();
}

if (problems.length > 0) {
  console.error(`Accessibility check failed: ${problems.length} problem(s) in ${states} page states.\n`);
  for (const problem of problems) console.error(`- ${problem}\n`);
  process.exit(1);
}
console.log(`Accessibility check passed: ${states} page states (staff flow and records manager page; light and dark; 375 and 1280 pixels wide), 0 violations.`);
