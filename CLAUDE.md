# records-archive

A tool a college installs in its own AWS account. Staff pick their department and a record
series from the college's records schedules; the page tells them in plain words what belongs
there and which fiscal years are due; their files upload straight from the browser to an S3
bucket in the Glacier Deep Archive storage class, each file under its own record number such
as `100.01.2026.202612113` (series, fiscal year, upload date in the college's time zone, and
the day's running count across the archive; see `src/shared/code.ts` and the README). A
records manager can find records by number, ask for a file or a deposit back, place holds,
void mistakes, see what has come due, load a new schedules file and export the index.

Deposits made before record numbers have a shared `code` (`rec-100-06-fy2018`), no `stem`,
and files with no `recordNumber`. They must keep listing, finding and voiding; nothing
migrates them.

Status: version 1 is built and passes its checks with in-memory stand-ins and mocks. On
2026-12-11 the template passed `sam validate --lint`, built, and deployed in a real AWS account
in passcode mode with Object Lock off. There, passcode-mode manager sign-in with an emailed
code, loading a schedules file, and a browser deposit of three files (one sent in parts) into
Deep Archive with a matching manifest checksum were proven. By 2026-12-16 the same install had
also proven record numbers (one per file) and getting single files back at the slower speed,
with downloads identical to what went in. "Get all of these back", the Records managers list,
self-registration (`SelfRegistration`: people register, confirm their own address through SES,
get a role from a records manager and sign in with an emailed code), college sign-in, the
bucket policy and break-glass role, and Object Lock on are still unproven (`docs/install.md` lists them). **Nothing is released**: no version, no tag.

## Checks

```
npm ci
npx playwright install chromium   # once per machine, for the accessibility check
npm run check
```

`npm run check` runs, in order: the type check (`tsc --noEmit`), the tests (`vitest run`),
the private check (`npm run check:private`) and the accessibility check
(`npm run check:a11y`). It must pass before every commit.

- The private check looks through every tracked file for terms listed in a `.private-terms`
  file (ignored by git; see `.private-terms.example`) or the `PRIVATE_TERMS` environment
  variable. With no terms set it says so and passes, so set them on your machine.
- The accessibility check builds the page, starts the local server on a free port, and runs
  axe-core over every state of both pages in light and dark, at 375 and 1280 pixels wide. It
  stops its own server and browser.
- `npm run dev` serves the page on this machine against in-memory stand-ins and made-up data.
  Stop it when you are done.
- `npm run build:service` runs `sam build` with this repo's esbuild on the PATH (a bare
  `sam build` cannot find it). It builds only; it never deploys.

## Rules

- This repo is public (MIT licence), so everything in it, every commit message and every pull
  request is read by anyone. The rules below matter more for that.
- Never name a real institution, town or person anywhere: code, tests, sample data, docs,
  commit messages, pull request text. The sample college is "Example College", with made-up
  departments and series. Do not copy wording from any real schedule.
- A college's real schedules never enter the repo. `/schedules/` and `*.schedules.json` are
  ignored by git for that reason.
- No AWS keys, bucket names or account ids in the repo.
- Never deploy, create AWS resources or call AWS from a test or a check. Tests use the
  in-memory stand-ins in `src/api/memory.ts` and `aws-sdk-client-mock`. Addresses that are
  signed in tests are signed locally with made-up credentials.
- The page follows the visitor's light or dark setting (light tokens on `:root`, dark under
  `prefers-color-scheme`, `color-scheme: light dark`, no toggle) and targets WCAG 2.2 AAA.
- Everything a staff member reads is plain language with no AWS terms.
- What a staff member sees for a series, and what a deposit records, comes from their
  department's own line in the schedules (`findLine`), never from the functional schedule's
  line.
- The service never deletes from the records bucket. Its role has no delete action, and
  `tests/template.test.ts` holds that in place. The background function (restores) may only
  ask for restores and write job files under `_admin/retrieval-jobs/`. It has `dynamodb:UpdateItem` (API function
  only) for one thing: the atomic add behind record numbers (`Index.reserve`). Its SES rights
  beyond sending are pinned by a test: `ses:GetAccount`, and `ses:GetEmailIdentity`,
  `ses:CreateEmailIdentity`, `ses:VerifyEmailIdentity` on this account's `identity/*`; no
  SES delete.
- Default branch is `main`. Commit style: conventional commits, imperative mood.

## Layout

- `src/shared/` fiscal years, retention rules, record numbers and object keys, the schedules
  file. Used by the page and the service alike. The counting rule for record numbers is
  `countFor` in `src/shared/code.ts`.
- `src/tools/` the schedules converter and checker (`npm run schedules:build`,
  `npm run schedules:check`).
- `src/api/` the service. `ports.ts` names what it needs (object store, index,
  mailer, mail check, clock); `memory.ts` holds the stand-ins; `aws.ts` the real ones; `lambda.ts` the
  entry points; `http.ts` the routes. `retrievals.ts` also holds "get all of these back": one
  retrieval per deposit under a group id, asked for by the background function in rounds
  started by job files (`runRetrievalJob`).
- `src/api/managers.ts` the stored list of records managers and of extra notice addresses.
  `ManagerEmails` only seeds it while it is empty; `ManagerRecovery` replaces it once per
  list. Nothing is taken out of the index: a removed address keeps its item, marked removed.
  Every manager request reads the list (`isManager` in `http.ts identify`). SES sandbox
  checks sit behind the `MailCheck` port (`SesMailCheck` in `aws.ts`).
- `src/api/people.ts` self-registration (passcode mode with `SelfRegistration` on): the
  public `register` route, the stored people (`people / person#<address>`, never deleted),
  the depositor role a records manager gives (some departments or any), and sign-in by
  emailed code for people with a role. The records manager role stays the stored list in
  `managers.ts`; "make a records manager" adds to it. Rules that must hold: registering and
  asking for a code answer the same whatever the address is to the archive; links and codes
  are limited for one address and for all together (`maxRegistrationsPerDay`,
  `PERSON_CODES_PER_DAY`); a person's code can never stand in for a records manager's; a
  person session's departments are read from the stored role on every request
  (`currentPersonSession` in `http.ts identify`). The email SES sends to confirm an address
  is AWS's own and cannot be reworded in the sandbox, so the page names its sender: that is
  the one place a staff member reads "Amazon Web Services".
- `src/web/` the two pages (`index.html` for staff, `admin.html` for the records manager),
  plain HTML, CSS and TypeScript with no framework. `session.ts` shares the sign-in between
  the open tabs of one browser (sessionStorage in each tab, handed over a BroadcastChannel;
  never localStorage or a cookie).
- `src/dev/server.ts` the local server. It also holds the content security policy, which
  `template.yaml` must send word for word (a test compares them).
- `template.yaml` the AWS SAM template. Written with long-form functions (`Ref:`, `Fn::Sub:`)
  so the tests can read it as plain YAML.
- `docs/install.md` for the person installing it; `README.md` for the records manager.

## Releasing

Nothing is released yet and there are no release steps. Do not add a version, tag or
changelog entry until an install in a real AWS account has been tested.
