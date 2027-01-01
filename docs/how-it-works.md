# How it works inside

The site is one [Cloudflare Worker](https://developers.cloudflare.com/workers/) with a D1 database. It renders every page on the server and sends no JavaScript. Everything stays within Cloudflare's free plan, which is why the hourly job does a limited amount of work per run.

## Where things are

| Folder          | What's in it                                         |
| --------------- | ---------------------------------------------------- |
| `content/`      | Every sentence the site and PyCal Gate write         |
| `src/routes/`   | The pages and the webhook                            |
| `src/views/`    | The parts pages share                                |
| `src/lib/`      | What the site decides, reads, and stores             |
| `src/cron/`     | The hourly job                                       |
| `src/config.ts` | Addresses, documents, kinds of item, and bots        |
| `migrations/`   | The database                                         |
| `scripts/`      | The build, the preview, and the check after a deploy |

`scripts/build.mjs` checks the wording and turns it into `src/generated/`, which git ignores. It runs on its own before the tests, the type check, and `wrangler`. When a page fills in different `{placeholders}`, run `npm run content:contract` to record it in `content/contract.json`.

## Agreeing

`/join` shows the stored text of each document with its own box, so what someone agreed to never changes afterwards. One hidden field catches bots that fill in everything.

An owner publishes a new version as minor or material:

- **Minor:** nobody has to do anything.
- **Material:** everyone who agreed before has `resign_days` to agree to it, then `grace_days` more. Until both have passed, they still count as having agreed.

The deadline is fixed when the version is published. The days after it follow the `grace_days` setting, so changing that setting moves them for everyone.

The site works out who has agreed from the dates each time it's asked. The hourly job only records the change in the log.

## PyCal Gate

GitHub sends each new or reopened issue, pull request, and discussion to `/webhooks/gate`. An item is fine when its author has agreed, can write to the repo, or is a bot listed in `src/config.ts`. What happens to the others depends on the repo's setting for that kind of item:

- **Off:** nothing.
- **Observe:** the item is counted.
- **Enforce:** the item is closed and locked, with a comment on how to agree. Anything opened before enforce was turned on stays as it is.

A maintainer who reopens an item keeps it open. A repo can also let authors ask for it: once they've agreed, the comment's link shows them a button, and the hourly job reopens the item after checking that they opened it and that it's still closed.

Closes are sent right after the webhook is answered. The hourly job retries the ones that failed and looks for items whose webhook never arrived.

Every public PyCalendar repo the App is installed on is registered with everything off. Private repos and repos outside PyCalendar never are. When a repo is renamed, made private, moved, or deleted, the site follows. A repo's contributing guide comes from [pycal.org's package list](https://pycal.org/packages.json).

## Suspensions and bans

The moderators decide them under the Code of Conduct. One admin records the decision, and it takes effect when a second admin confirms it. Nobody can act on their own case.

The database doesn't say who is banned. It keeps a fingerprint of the account's ID number, made with the `BAN_PEPPER` secret, which also means that deleting your data doesn't end a ban. While a ban lasts, the account can't agree to the rules, and repos that enforce close its new items. The person can see the ban, the rule, and how to appeal, but not who decided.

## People's data

`/status/data` shows everything the site keeps about someone in plain words, with a download. Reading the log there has a daily limit, because each look reads the whole log.

The log is a chain: each entry holds a fingerprint of the one before, so a change would show. It refers to people by a random code. Deleting someone's data removes what links the code to their account, and the log stays as it was.

There's one exception. If someone used the admin pages, `admin_links` keeps that link for `KEPT.adminLinkYears` after the last thing they did there, so the log can still show which admin did what.

`src/lib/privacy.ts` has how long everything else is kept. If you change one of those times, a test fails to remind you that the [privacy policy](https://pycal.org/privacy/#join-pycal-org) has to change too.

## The hourly job

`src/cron/index.ts` runs these in order, and one failing doesn't stop the rest:

1. Delete what we no longer keep.
2. Look for items whose webhook never arrived.
3. Record who has to agree again and whose agreement has ended.
4. Send closes and reopens.
5. Run the security checks.
6. Send alerts.

## The database

A migration only adds things, so the code that's already running keeps working during a deploy. One that has to remove or rename something explains why on a `-- destructive-ok: <reason>` line. Nothing may change the log, the anchors, or the published documents, and `migrations/0001_init.sql` stays as it is.
