// npm run dev    Serves the page against in-memory stand-ins, with the sample college.
// Nothing is sent to AWS and nothing is kept. Stop it with Ctrl+C.

import { buildWeb, loadDevServer } from './lib.mjs';

await buildWeb();
const dev = await loadDevServer();
// TIME_ZONE sets the college's time zone, the date in each record number, as it does on a real install.
const server = await dev.startDevServer({
  port: Number(process.env.PORT ?? 8787),
  config: process.env.TIME_ZONE ? { timeZone: process.env.TIME_ZONE } : {},
  // Files asked for come back by themselves after 20 seconds, one every half second after
  // that, so Get records back shows its progress. A real archive takes 12 to 48 hours.
  restoreAfterMs: 20_000,
});

console.log(`Staff page:            ${server.url}/?department=Business%20Office`);
console.log(`  department passcode: ${dev.DEV_DEPARTMENT_PASSCODE}`);
console.log(`Register, or sign in with a code: ${server.url}/`);
console.log('  sam@example.edu has a role. Anyone who registers is confirmed by registering a second time,');
console.log('  or by "Send the link again" under People on the records manager page.');
console.log(`Records manager page:  ${server.url}/admin.html`);
console.log(`  email:               ${dev.DEV_MANAGER_EMAIL}`);
console.log(`  passcode:            ${dev.DEV_MANAGER_PASSCODE}`);
console.log('  The emailed sign-in code is printed here instead of being sent.');
console.log(`Time zone for record numbers: ${server.deps.config.timeZone}`);
console.log('Files asked for come back by themselves after 20 seconds (a real archive takes 12 to 48 hours).');

let shown = 0;
const timer = setInterval(() => {
  for (const mail of server.deps.mailer.sent.slice(shown)) {
    console.log(`\n--- email to ${mail.to.join(', ')}: ${mail.subject}\n${mail.text}\n---`);
  }
  shown = server.deps.mailer.sent.length;
}, 500);

process.on('SIGINT', () => {
  clearInterval(timer);
  void server.close().then(() => process.exit(0));
});
