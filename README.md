# records-archive

Lets college staff put electronic records into long-term archive storage, guided by the
college's own records schedules, with no code and no knowledge of the storage behind it.

**Status: version 1 is built and passes its own checks. It has been installed in one real AWS
account, in passcode mode with Object Lock off. There, between 2026-12-11 and 2026-12-16, the
records manager signed in with an emailed code, loaded a schedules file, deposited files from
a browser into the archive under their own record numbers, asked for two of them back, and
downloaded copies identical to what went in. "Get all of these back", the Records managers
list, people registering themselves and signing in with an emailed code, college sign-in, the
bucket policy and break-glass role, and Object Lock on have not been tried on a real install,
so treat those as untested.** Installing is covered in
[docs/install.md](docs/install.md), which lists what has and has not been proven.

## What it does

For staff:

1. They open the page and pick their department and the kind of record (a "record series").
2. The page tells them in plain words what belongs in that series, who holds the official
   copy, how long it is kept, and which fiscal years are due to be sent now.
3. They pick the year and their files. The files go straight from their browser into the
   archive. Nothing passes through a shared drive or an inbox.
4. Each file gets its own record number, such as `220.01.2026.202612113`. The last screen and
   an email list every file with its number.

For the records manager, on a separate page:

- **Find** records by a whole record number (the deposit that file is in, with the file
  marked), by the start of one such as `220.01.2026` or `220.01` (everything under it), or by
  department, series or year.
- **Come due**: see which deposits have reached the end of their retention period. The tool
  never destroys anything; it only tells you what is due.
- **Holds**: place a hold on a series and year, a series or a department so its deposits are
  left out of the come-due list, and lift it later.
- **Get records back**: ask for one file by its record number, or a whole deposit, to be
  brought back. This takes up to 12 or 48 hours, by your choice (the slower one costs less).
  You get an email when the files are ready, and they can be downloaded for 7 days.
- **Get all of these back**: when Find lists more than one deposit (for example a whole
  series, `220.01`, or a series and year, `220.01.2025`), ask for all of them at once. Before
  anything is asked for, the page shows how many deposits and files, the total size, the rough
  cost at each speed, and what is left out: void deposits, unfinished deposits, and files
  already asked for that are still on their way back or ready to download. Deposits on hold
  are included: a hold stops records being destroyed, not being got back. One request can ask
  for at most 2,000 files and 200 GB unless the install says otherwise (`MaxRetrievalFiles`,
  `MaxRetrievalGb`); a bigger search is refused with a request to narrow it, never cut short.
  Get records back then shows the request as one thing ("Series 220.01, 14 deposits, 212
  files") with how many files are ready, each deposit with its own download links once it is
  back, and you get one email when everything is ready. The asking is done by the archive
  itself, so closing the page does not stop it.
- **Void** a deposit made by mistake. The files stay in the archive, marked as void.
- **Schedules**: load a new schedules file when the schedules change.
- **Passcodes**: set each department's passcode, if the college uses passcodes.
- **People**: if the install lets people register themselves (see "Registering" below), this
  lists everyone who has, in three groups: confirmed and waiting for you to give a role,
  still waiting to confirm their address, and with a role. For a confirmed person you choose
  what they may do: nothing, send records for the departments you tick, or send records for
  any department. You can change that or take it away at any time, and it counts at once,
  even if they are signed in. "Make a records manager" adds them to the Records managers
  list below. The first time you give someone a role, the archive emails them to say so.
  Records managers are listed here too, including ones who never registered. Opening the
  list looks up who has confirmed since last time, a few people at a time; "Look again"
  looks up more. For someone who never opened their link, "Send the link again" sends a new
  one.
- **Records managers**: add another records manager by email address, or remove one. Any
  records manager can remove any other, but not themselves, and the last one cannot be
  removed: with only one, the page says so and suggests adding a second. A removed manager is
  shut out at once. The install's `ManagerEmails` setting only starts this list; after that
  the list on this page is what counts. If every manager is ever gone, whoever installed the
  archive can put one back with the `ManagerRecovery` setting (see the install guide).
  Below it, **Also send deposit notices to** lists addresses that get a copy of every
  deposit notice and have no other access. While the archive's email is new, AWS has to
  email each new address a link to confirm; the page shows who has, with "Send the link
  again".
- **Export** the index, one row per file with its record number, or the come-due list, as a
  spreadsheet file.
- **Send records for any department**: the "Staff page" link keeps you signed in and asks
  which department the records are from. The deposit records you as the sender.

Every change the records manager makes is written to a log that cannot be edited.

**Signing in.** With department passcodes, the install can name the college's email domain
(`AllowedEmailDomain`). Then staff and the records manager must sign in with an address in
exactly that domain, as well as the passcode, and the page says which domain. This does not
prove someone owns the address they type: deposits made with a department passcode still
show the sender as not verified.

**Registering.** An install that uses passcodes can also let people register themselves
(the `SelfRegistration` setting). It works like this:

1. On the staff page, a person chooses "Register" and gives their name and their college
   email address. Only an address in the college's domain is taken; any other is refused
   with a message naming the domain.
2. An email arrives asking them to confirm the address. It comes from Amazon Web Services,
   whose email service the archive uses, not from the college: the sender is
   `no-reply-aws@amazon.com` or `no-reply-aws@verification.amazonses.com`, and the subject
   starts "Amazon Web Services - Email Address Verification Request". The archive cannot
   change that email's wording. They open the link in it within 24 hours. The page after
   registering tells them all this.
3. A records manager gives them a role under People. Until then a confirmed person can do
   nothing.
4. From then on they sign in on the staff page with their email address and a 6-digit code
   the archive emails them each time. There is no passcode to remember, and deposits they
   make show the sender as verified, because only someone who can read that mailbox can
   sign in. Someone with a role for several departments chooses which one each time.

Registering twice does no harm: the link is sent again, at most once every 10 minutes and 3
times a day to one address, and there is one entry for the person however often they ask.
The page never says whether an address is already registered or has a role. To keep
strangers from using the page to send email, the archive sends only so many confirmation
links a day in all (50 unless the install says otherwise); after that, registering says to
try again tomorrow.

Department passcodes keep working beside this. The staff page opens on sign-in by emailed
code, with "Use a department passcode" under it, and a link that names a department (the
kind the Passcodes part gives you) opens the passcode form directly. Records managers still
sign in to the records manager page with the records manager passcode and an emailed code.
A records manager can also sign in on the staff page with a code alone, which lets them
send records for any department and nothing more.

A sign-in lasts 8 hours and is shared by every open tab of the site in the
same browser: a page opened in a new tab, such as the staff page from the records manager
page, is already signed in. Signing out in one tab signs out every tab, and closing the last
tab of the site ends the sign-in, so on someone else's computer either is enough. Nothing is
kept after the browser's tabs of the site are closed. (A browser that reopens closed tabs with
their contents, for example with "reopen closed tab", can bring a sign-in back until its 8
hours are up; sign out to be sure.)

## Record numbers

Every file gets its own record number when it is sent:

```
220.01.2026.202612113
|      |    |       |
|      |    |       running number: the files numbered that day, plus 1
|      |    the date it was sent (11 December 2026), in the college's time zone
|      fiscal year 2026 (named for the year it ends in)
series 220-01, with each hyphen turned into a dot
```

- The fiscal year is the year the records are from. For a series kept by event and not by
  year (for example "until the policy is replaced"), it is the fiscal year the event happened
  in.
- The running number counts every file numbered that day across the whole archive, whatever
  its series, and starts again at 1 each day. It has no leading zeros, so the tenth file of
  the day ends `2026121110`.
- The date is the date where the college is, set by the `TimeZone` install setting: a file
  sent at 11:30 at night is dated that day, not the next.
- Numbers are given when sending starts, all at once for the files of one deposit. If a
  deposit is never finished, its numbers are not used by anything else, so the numbers of a
  day can have gaps. That is expected.
- The first three parts, such as `220.01.2026`, are shared by everything of one series and
  year. The page uses them where it needs a name for a group: on the staff page while choosing,
  on each deposit on the records manager page, and for holds.

A series number can hold only letters and digits, with single hyphens or dots between them
(the schedules checker refuses anything else), so every record number is letters, digits and
dots.

A deposit is still the unit staff send and the records manager voids, holds or gets back
whole: it keeps its own deposit number, title, sender, department, series, year and
disposition, and its manifest lists each file with its record number.

**Deposits sent before record numbers.** Deposits made before this change carry one code for
the whole deposit, such as `rec-100-06-fy2018`, and their files have no numbers of their own.
They are shown with that code, can be found by it (or by `100.06.2018`, or by the start of
their series such as `100.06`), voided and got back as before, also with "Get all of these
back". They are not renumbered or moved.

### Where files are kept

In the archive storage each file sits in a folder named by its own record number, inside a
folder for its deposit, inside a folder for its series and year:

```
220.01.2026/20261211T153000Z-k3f9/220.01.2026.202612113/invoices.pdf
220.01.2026/20261211T153000Z-k3f9/manifest.json
```

So the storage can be read without the index, and nothing is ever written over: two files
with the same name, in one deposit or on different days, always have different numbers. The
manifest, a small file describing the deposit and listing each file's record number, size and
checksum, stays in ordinary storage beside the files so it can be read at once. Deposits sent
before record numbers stay where they were, under `rec-100-06-fy2018/<deposit number>/files/`.

## The schedules file

The tool reads the college's schedules from two spreadsheets saved as CSV. The `sample/`
folder holds a made-up pair for "Example College" to copy from.

`series.csv` has one row per record series in the functional schedules:

| Column | What goes in it |
| --- | --- |
| `series_number` | The series number, such as `220-01`. |
| `function_number`, `function_name` | The function the series belongs to, such as `220`, `Money and Purchasing`. |
| `series_name` | The name staff will see. |
| `function_text` | A plain description of what belongs in the series. |
| `official_holder` | Who keeps the official copy. |
| `unofficial_holder` | Who else may hold copies. |
| `active`, `inactive`, `total` | The retention periods, as written in the schedule. |
| `unofficial_retention` | How long unofficial copies are kept. |
| `disposition` | What happens at the end, such as `Destroy securely`. |
| `authority_event` | The authority for the rule, or what the "event" is. |

`department_series.csv` has one row for each series a department uses, with the columns
`department`, `division`, `liaison_email` and `series_number`, followed by the same columns as
above from `series_name` onward. Leave those empty to use the series' own values; fill one in
where the department's schedule says something different. Staff always see their own
department's line.

Retention periods the tool understands, in any mix of capitals and spacing, with `AY`
(academic year) read the same as `FY`:

| Written as | Meaning |
| --- | --- |
| `Permanent` | Kept for good. |
| `3 FY` | Three fiscal years. |
| `Current FY`, `Current FY + 2` | The current fiscal year, plus that many more. |
| `Event + 5 FY` | Five fiscal years after the event. |
| `None`, `N/A` | No period. |

Anything else is kept word for word and shown to staff as written, but the tool cannot work
out dates from it. The checker lists each one as a warning so you can decide whether to
reword it.

To turn the two CSV files into the one file the tool loads, and check it:

```
npm ci
npm run schedules:build -- series.csv department_series.csv college.schedules.json --college "Example College"
npm run schedules:check -- college.schedules.json
```

Errors (a missing column, the same series twice, a department named twice for one series, a
series number that cannot go in a record number) stop the file being written. Warnings (a period the tool cannot read, a department line for a
series that is not in `series.csv`) do not. Then load `college.schedules.json` on the records
manager page under Schedules. Deposits already made keep the values they were made with.

Keep the college's real schedules out of this repo. Git ignores `/schedules/` and any file
ending `.schedules.json` for that reason.

## Licence

MIT. See [LICENSE](LICENSE). There is no released version yet: use `main`, and read the
status at the top of this page first.

## For developers

See [CLAUDE.md](CLAUDE.md). In short: `npm ci`, `npx playwright install chromium`, then
`npm run check`. `npm run dev` serves the page on your machine with made-up data and no AWS.
