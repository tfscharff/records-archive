# Installing the records archive

For the IT person installing the tool in the college's own AWS account.

> **This install has been tried in one account only, and only in part.** From 2026-12-11 it
> ran in a real AWS account in passcode mode with Object Lock off; the records manager signed
> in with an emailed code, loaded a schedules file, deposited files from a browser, and got
> two of them back. "Get all of these back", the Records managers list, college sign-in, the
> bucket policy and break-glass role, and Object Lock on have not been tried. Try it
> in a test account, make the test deposit at the end of this page, and get a record back,
> before any real record goes in. The list at the bottom says what has been proven and what
> has not.

## What gets created

One CloudFormation stack, containing:

- a **records bucket** for the deposits. Public access is blocked, it is encrypted and
  versioned, and its bucket policy denies deleting objects and changing its policy, lifecycle
  or versioning to everyone but one break-glass role. Files go into the Glacier Deep Archive
  storage class; the small manifest and log files stay in the standard class.
- an **index table** (DynamoDB, on-demand, with point-in-time recovery). Besides the
  deposits, it keeps one small item per day counting the files numbered that day; the service
  adds to it in one atomic update (its only `UpdateItem` use), so two deposits started at the
  same moment never share a record number.
- the **page**: a private bucket behind a CloudFront distribution, which also passes `/api/*`
  to the service.
- the **service**: an HTTP API and two Lambda functions. Neither function's role has any
  delete action.
- a rule that tells the service when a file has been brought back from Deep Archive, and a
  second rule that wakes it when the service writes a job file under
  `_admin/retrieval-jobs/` in the records bucket. That is how "Get all of these back" asks
  for thousands of files without the records manager's page waiting: the web request records
  what was asked for and writes the job file; the background function asks Deep Archive for
  each file, 8 at a time, for up to 5 minutes, and writes the next round's job file if
  anything is left (at most 20 rounds). Its role can ask for restores and write only those
  job files; it has no delete action.
- a generated signing secret, and log groups kept for 365 days.
- only if you choose the college's own sign-in: a Cognito user pool, federated to your
  identity provider.

The records bucket and the index table are kept if the stack is deleted.

## Before you start

1. An AWS account the college owns, and a region. Use one region for everything.
2. On your machine: Node.js 22 or later, the AWS CLI, and the AWS SAM CLI, signed in with
   rights to create the resources above.
3. **Email.** In Amazon SES, in the same region:
   - verify the domain you will send from (add the DNS records SES gives you);
   - ask AWS to move the account out of the SES sandbox. Until that is granted, SES sends
     only to addresses you have verified one by one, so notices to staff will fail. A deposit
     still succeeds when its notice fails, and the page says the notice was not sent.
   - **While in the sandbox, use lower case.** The service sends every address in lower case,
     and SES treats capital letters as a different address, so an address verified as
     `Records@example.edu` does not cover `records@example.edu`. Verify each address in lower
     case, and give `ManagerEmails` and `SenderEmail` in lower case too. If the records
     manager's sign-in code cannot be sent, the sign-in page says so and asks them to tell
     you; nothing is saved.
   - **Records managers in the sandbox.** When a records manager adds an address on the
     "Records managers" page (another manager, or an address that gets deposit notices), the
     service asks SES to email it the confirmation link, and the page shows whether each
     address "can receive email" or is "waiting for them to confirm the link AWS emailed
     them", with "Send the link again". An address in a domain you verified in SES counts as
     confirmed. Out of the sandbox the page shows none of this. If a notice cannot go to one
     address, the others still get it. For this the API function may read the SES account,
     and read, create and re-verify SES identities in this account and region; it cannot
     delete any.
4. Decide how staff sign in:
   - `passcode`: each department gets a link and a passcode. Simplest; no identity provider.
   - `college`: staff use the college's own sign-in (Google, or any OIDC or SAML provider such
     as Microsoft Entra ID). You will need to register this tool with the provider.
5. The records manager's email address or addresses. If you will set `AllowedEmailDomain`,
   they must be in that domain.
6. Decide on Object Lock (see below). It can only be chosen when the bucket is created.

## Deploy

From a copy of this repo:

```
npm ci
npm run build:service
sam deploy --guided --capabilities CAPABILITY_IAM
```

`npm run build:service` runs `sam build`. Run it instead of a bare `sam build`: the service is
built with esbuild, `sam build` looks for esbuild on the PATH, and esbuild is installed by
`npm ci` in `node_modules/.bin`, which a plain terminal does not search. A bare `sam build`
stops with "Cannot find esbuild". The script puts `node_modules/.bin` on the PATH for that one
run, on Windows, macOS and Linux. Anything after `--` goes on to `sam build`.

**Capabilities.** The template creates IAM roles (the break-glass role, and one role for each
of the two functions), so `sam deploy` needs `--capabilities CAPABILITY_IAM`. None of those
roles has a fixed name, so `CAPABILITY_NAMED_IAM` is not needed; giving it as well does no
harm. A test holds the template to this.

**Usage reporting.** The SAM CLI sends anonymous usage data to AWS unless the environment
variable `SAM_CLI_TELEMETRY` is `0`. `npm run build:service` sets it to `0` for the build
unless you have set it yourself. To turn it off for `sam deploy` as well, set it in the
terminal first: `$env:SAM_CLI_TELEMETRY = "0"` in PowerShell, `set SAM_CLI_TELEMETRY=0` in
the Windows command prompt, `export SAM_CLI_TELEMETRY=0` on macOS or Linux.

`sam deploy --guided` asks for each setting:

| Setting | What to give |
| --- | --- |
| `CollegeName` | The name staff should see. |
| `FiscalYearStartMonth` | 1 to 12. Default 7 (July). A fiscal year is named for the year it ends in. |
| `TimeZone` | The college's time zone, as a name such as `America/Chicago` or `Europe/London`. Default `America/New_York`. Each record number holds the date a file was sent, and this decides where that date changes at midnight. A name the system does not know stops the service starting, with an error naming `TIME_ZONE`. |
| `SignInMode` | `passcode` or `college`. |
| `ManagerEmails` | The first records manager's address; several separated by commas. It only starts the list: on the first run (of a new install, or of an install updated to this version) the addresses are copied into the stored list, and from then on records managers are added and removed on the records manager page ("Records managers") and this setting is ignored for sign-in and notices. Changing it later changes nothing. |
| `ManagerRecovery` | Leave empty. For when nobody who can still sign in is a records manager (they left, or lost their email). Set it to the new records manager's address (several separated by commas) and deploy: on its next request the service replaces the list of records managers with these addresses, once, and writes a log entry naming who was removed. Then clear it and deploy again. Nobody signed in to the page can do this; only someone who can deploy the stack. |
| `SenderEmail` | The address notices come from, in the domain you verified in SES. |
| `EarliestYearFloor` | How many fiscal years back the page lists as due. Default 10. |
| `MaxFileGb`, `MaxDepositGb`, `MaxFiles` | Limits for one file, one deposit, and the number of files. Defaults 5, 20 and 500. |
| `MaxRetrievalFiles`, `MaxRetrievalGb` | The most files, and GB, the records manager can get back with one "Get all of these back". Defaults 2000 and 200. A bigger search is refused with a request to narrow it. An install made before these settings uses the defaults. |
| `ObjectLock` | `off` or `on`. See below. |
| `AllowedEmailDomain` | The college's email domain, such as `example.edu`. Needed for college sign-in. With passcodes it is optional: when set, staff and the records manager must sign in with an address exactly in that domain (not a subdomain), as well as the passcode, and the sign-in page names the domain; when empty, any address is taken, as before. Records manager addresses must then be in the domain too: one outside it is refused at sign-in. Either way the passcode page does not prove a staff member owns the address they type. |
| `IdpType`, `IdpClientId`, `IdpClientSecret`, `IdpMetadataUrl`, `DepositorEmails` | College sign-in only. See below. Leave empty for passcodes. |

SAM saves your answers in `samconfig.toml`. Git ignores that file, and the `.aws-sam` build
folder; keep both out of any repo, because `samconfig.toml` can hold the identity provider's
client secret.

**Without `--guided`.** You can give every setting on the command line instead, but a value
with a space in it (such as the college's name) is cut at the space if you write it as
`CollegeName=Example College`. Use the long form, with the whole pair in single quotes and the
value in double quotes:

```
sam deploy --stack-name records-archive --resolve-s3 --capabilities CAPABILITY_IAM --parameter-overrides 'ParameterKey=CollegeName,ParameterValue="Example College"' 'ParameterKey=SignInMode,ParameterValue=passcode' 'ParameterKey=ManagerEmails,ParameterValue="records@example.edu"' 'ParameterKey=SenderEmail,ParameterValue=archive@example.edu' 'ParameterKey=ObjectLock,ParameterValue=off'
```

Put double quotes round any value that has a space or a comma in it, such as several
`ManagerEmails`. `sam deploy --guided` asks for each value in turn and avoids the problem.

When it finishes, note the stack's outputs: `SiteUrl`, `SiteBucketName`, `DistributionId`,
`RecordsBucketName`, `BreakGlassRoleArn` and, for college sign-in, `SignInDomain`.

## Upload the page

```
npm run build:web
aws s3 sync dist/web s3://<SiteBucketName> --delete
aws cloudfront create-invalidation --distribution-id <DistributionId> --paths "/*"
```

Staff use `SiteUrl`. The records manager uses `SiteUrl` followed by `/admin.html`.

To use the college's own web address instead of the CloudFront one, add a certificate and an
alias to the distribution yourself; the template does not do this. If you do, the records
bucket's CORS rule, the sign-in callback addresses and the `SITE_URL` setting in the template
must be changed to the new address as well.

## Updating an install

Build and deploy again the same way, then upload the page again. `sam deploy --guided` asks
for any new setting; an install made before record numbers gains `TimeZone` (give the
college's own, or keep the default) and the service's right to update the index table for
its daily count. Deposits made before record numbers keep their shared code, such as
`rec-100-06-fy2018`, and their old place in the bucket; they are listed, found and voided as
before, and are never renumbered or moved. The layout of the bucket is described in the README
under "Where files are kept".

## First sign-in by the records manager

**Passcodes.** No records manager passcode exists after the install. The first person to open
`/admin.html` with an address listed in `ManagerEmails` chooses one (12 characters or more).
A 6-digit code is then emailed to that address, and the passcode is saved only once the code
is entered. So do this straight after deploying, and check SES can deliver to that address
first. Every later sign-in asks for the passcode and a fresh emailed code. Five wrong tries
lock sign-in for 15 minutes.

**College sign-in.** The records manager signs in like anyone else; whoever's address is on
the stored list of records managers (started from `ManagerEmails`) gets the records manager
page.

**More records managers.** Once signed in, a records manager can add others, and remove any
other, under "Records managers". An added manager signs in exactly as above. Nobody can
remove themselves, and the last one cannot be removed. A removed manager is refused at their
next request, even with hours left on their sign-in. If every manager is gone, see
`ManagerRecovery` above.

## Load the schedules

Nobody can deposit until a schedules file is loaded. The records manager builds it from two
CSV files (see the README), then loads it on `/admin.html` under Schedules. Keep the college's
real schedules out of this repo.

## Passcodes for departments

On `/admin.html` under Passcodes, the records manager sets a passcode (8 characters or more)
for each department, and sends each department its link and passcode. The link is `SiteUrl`
followed by `?department=` and the department's name, and the page shows it ready to copy.
Staff choose their department from a list of the departments in the schedules; the link
chooses it for them. Change a passcode whenever someone who knew it leaves.

## College sign-in

Give these settings at deploy time:

| Setting | Google | OIDC | SAML |
| --- | --- | --- | --- |
| `IdpType` | `google` | `oidc` | `saml` |
| `IdpClientId`, `IdpClientSecret` | from Google | from the provider | leave empty |
| `IdpMetadataUrl` | leave empty | the issuer address | the metadata address |
| `AllowedEmailDomain` | the college's email domain, such as `example.edu` | same | same |
| `DepositorEmails` | empty to let in everyone in the domain; or a list of addresses | same | same |

There is a circle to break: the provider wants this tool's redirect address before it issues a
client id, and the address exists only after the deploy. Deploy once in `passcode` mode, or
with placeholder values, read `SignInDomain` from the outputs, register
`https://<SignInDomain>/oauth2/idpresponse` (Google, OIDC) or
`https://<SignInDomain>/saml2/idpresponse` (SAML, with the user pool's URN as the audience)
with the provider, then deploy again with the real values.

The provider must send the person's email address. The service lets someone in only if that
address is in `AllowedEmailDomain` and, when `DepositorEmails` is not empty, on that list or
on the list of records managers.

## Object Lock

`ObjectLock: on` creates the bucket with S3 Object Lock enabled, which lets you set retention
that nobody, not even the account's root user, can shorten. The template only enables it; it
sets no default retention, because records here have different periods. Read AWS's
documentation before turning it on: it cannot be turned off, and a retention period set in
compliance mode cannot be undone. Do not change this setting after the first
deploy: CloudFormation can only apply it by making a new, empty bucket.

## The break-glass role

`BreakGlassRoleArn` is the only identity that can delete an object from the records bucket or
change the bucket's policy, lifecycle or versioning. Any user in the account who is allowed
to assume it, and who signed in with multi-factor authentication, can use it for up to an
hour.

- Decide who may assume it, and write down that using it needs the records manager's
  agreement. Carrying out a destruction that has come due is the expected use.
- The protection is a bucket policy inside the same account. An account administrator who can
  assume the role, or edit the role, can get past it. It guards against mistakes and against
  the service being misused, not against the account's own administrators. Turn on CloudTrail
  data events for the bucket if you need a record of every use.
- Deleting an object in a versioned bucket hides it; destroying it means deleting each
  version by its version id.

## A first test deposit

1. Sign in as the records manager and load the sample schedules: build them with
   `npm run schedules:build -- sample/series.csv sample/department_series.csv sample.schedules.json --college "Test"`.
2. Set a passcode for one sample department (or use college sign-in) and open the staff page.
3. Deposit two small files and one larger than 16 MB, so more than one part is sent.
4. Check: the last screen and the confirmation email list each file with its own record
   number; the files are in the records bucket in the Deep Archive class, each under
   `<series>.<year>/<deposit number>/<record number>/<file name>` (for example
   `220.01.2026/20261211T153000Z-k3f9/220.01.2026.202612113/invoices.pdf`), with a
   `manifest.json` in the standard class in the deposit's folder; the deposit shows under Find,
   and a whole record number pasted into Find shows it with that file marked.
5. Under Get records back, ask for one file back by its record number at the 12-hour speed,
   and the whole deposit at the 48-hour speed. Check an email arrives as each is ready and the
   files download and match what you sent.
6. Void the test deposit, then load the college's real schedules.

## What has been proven, and what has not

Proven on 2026-12-11, in one real account, in passcode mode with Object Lock off:

- the template passed `sam validate --lint`, built and deployed, and the pages and
  `/api/config` answered through CloudFront;
- the records manager's first sign-in in passcode mode, with the 6-digit code emailed through
  SES (in the sandbox, to a verified address);
- loading a schedules file;
- a deposit of three files from a browser, one of them large enough to be sent in more than
  one part, through signed addresses that carry a checksum for each part (so the bucket's CORS
  rule and reading the `ETag` back work). The files landed in the Deep Archive class, and the
  manifest beside them was in the standard class with checksums that matched the files sent.

Proven in the same account between 2026-12-14 and 2026-12-16:

- record numbers: a deposit of three files, one sent in parts, each stored under its own
  record number with the day's count running 1, 2, 3, and the numbers in the confirmation
  email;
- getting a record back, one file at a time, at the slower (48-hour) speed: two files asked
  for from the manager page, one of them the file sent in parts. Both were ready about 36
  hours later; the "restore completed" event woke the background function, which marked each
  request ready and emailed the records manager; the copies downloaded from the page had the
  same SHA-256 as the files that went in. The requests were made on one build of the service
  and completed on the next.

Each of the following needs a real account and has not been checked yet:

- getting records back at the faster (12-hour) speed, a whole deposit at once, and the answer
  for a copy that is still on its way when the page asks;
- "Get all of these back": the "object created" event for a job file waking the background
  function, its role's two S3 rights, the 5-minute runs handing on to the next round, and
  the rate the archive accepts restore requests at (the function sends 8 at a time);
- college sign-in: a deploy in that mode, sign-in through Cognito with a real identity
  provider, and the service's own check of the sign-in token against the user pool's
  published keys;
- the bucket policy and the break-glass role behaving as described;
- a deploy with Object Lock on;
- email out of the SES sandbox, and the notices to staff and liaisons;
- the Records managers list on a real install: the list filled from `ManagerEmails` on the
  first run, `ManagerRecovery`, a removed manager refused at their next request, and the SES
  sandbox checks (`ses:GetAccount`, `ses:GetEmailIdentity`, `ses:CreateEmailIdentity`, and
  "Send the link again", which signs one SES `VerifyEmailIdentity` call by hand because the
  SES v2 interface has no way to resend the link). Whether `ses:VerifyEmailIdentity` and
  `ses:CreateEmailIdentity` accept being limited to `identity/*` as the template does is
  also unproven: if AWS refuses, the page says the link could not be sent;
- a deposit notice when SES refuses one address: the service then sends to each address on
  its own, so the others still get it;
- passcode sign-in held to `AllowedEmailDomain`, and the sign-in shared between tabs
  (BroadcastChannel) in the browsers the college uses;
- setting department passcodes and a department's own sign-in on a real install;
- cost. Deep Archive charges for at least 180 days of storage per object and for bringing
  records back; price your own volumes before relying on it.
