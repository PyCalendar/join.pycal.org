# join.pycal.org

Contributor agreements for the [Python Calendaring Ecosystem](https://pycal.org/).

People sign in with GitHub and agree to the pycal.org [Code of Conduct](https://pycal.org/code-of-conduct/) and [AI policy](https://pycal.org/ai-policy/). `/join` shows the stored text of each document with its own checkbox, and `/thanks` follows with each repo's contributing guide. New issues, pull requests and discussions in PCE repositories are open to people who have agreed. Once the gate is switched on for a repository, anyone else's will be closed with a short note pointing here. On `/status`, people can withdraw their agreement. `/status/data` shows everything kept about them in plain words, offers it as a JSON file that explains its own fields, and lets them delete it. Reading the log there counts against a daily limit per person, because each read scans the whole log. Deleting removes their GitHub account's ID number and the key their log entries are filed under, so the log stays and can still be checked, but nothing links it to them. Someone who hasn't agreed ticks every document again, even ones they signed before. Admins handle data requests that come by email on `/admin/people`, where they can download someone's data as the JSON file or as a page to read.

It runs on Cloudflare Workers with a D1 database, on the free plan.

## Development

You need Node.js 26 and [pre-commit](https://pre-commit.com/).

```sh
npm install
pre-commit install   # line endings, whitespace and JSON/YAML checks on every commit
npm test             # tests run in the Workers runtime against a local D1 database
npm run check        # lint, typecheck and tests, as CI runs them
npx wrangler d1 migrations apply DB --local
npm run dev          # local server with a local database
```

The `wrangler d1 migrations apply` line sets up the local database. Run it again after pulling a new migration.

Signing in locally uses the [PyCal Sign-in](https://github.com/apps/pycal-sign-in) GitHub App, which accepts `http://localhost:8787/auth/callback`. Put its `SIGN_IN_CLIENT_ID`, a client secret as `SIGN_IN_CLIENT_SECRET`, and `PUBLIC_ORIGIN=http://localhost:8787` in a `.dev.vars` file, which git ignores.

The admin pages publish new versions of the agreements. They're open to the owners of the PyCalendar org on GitHub, checked live, who have agreed to the rules and signed in recently. Anyone GitHub doesn't confirm as an owner, including people who aren't signed in, gets the same plain 404 as an unknown path, so owners sign in with `/login?next=/admin/gate`. A 404 there while signed in as an owner means GitHub didn't answer, so try again. They read the documents' sources through the PyCal Join GitHub App. Put its `JOIN_APP_CLIENT_ID`, its `JOIN_INSTALLATION_ID` and its private key as `JOIN_APP_PRIVATE_KEY` in `.dev.vars`. The Workers runtime only reads keys in `PKCS#8` form, which start with `-----BEGIN PRIVATE KEY-----`. GitHub's download is `PKCS#1` and starts with `-----BEGIN RSA PRIVATE KEY-----`, so convert it first with `openssl pkcs8 -topk8 -nocrypt -in <KEY_FILE>`.

The PyCal Gate GitHub App sends new and reopened issues, pull requests and discussions from the repos it's installed on to `/webhooks/gate`. Every public PyCalendar repo in its installation is registered with the gate off for its issues, pull requests and discussions; private repos and repos outside PyCalendar aren't, and a private repo's gate stays off. Its `repository` events turn a repo off and hide it when it's made private, transferred out or deleted, show it again, still off, when it's made public, and follow renames. When repos are added, pycal.org's `/packages.json` is read for each one's contributing guide and whether it's listed at all. A repo it doesn't list sends one notice to the alert room, and `/admin/gate` shows an entry to paste into pycal.org's `_data/packages.yml`. In observe mode it counts which items come from people who haven't agreed, and changes nothing on GitHub. In enforce mode it closes and locks them, with a comment pointing here; a maintainer who reopens one keeps it open. Closes are sent right after the webhook answers, and the hourly cron retries any that failed and catches items whose webhook never arrived. Delivery ids, what the gate decided about each item, and finished closes are deleted after the times `KEPT_DAYS` in `src/lib/enforce.ts` sets. It's private, and `docs/apps/pycal-gate.json` records its settings. Its webhook must send JSON, since the site refuses form posts from other sites. The admin page `/admin/gate` sets each repo to off, observe or enforce for issues, pull requests and discussions, shows the counts, and lists closes that failed, with a button to retry. Enforce is refused until the installation has accepted write on issues, pull requests and discussions. Tests use recorded events, so you don't need the App locally. To try it anyway, put its `GATE_APP_CLIENT_ID`, its webhook secret as `GATE_WEBHOOK_SECRET` and its private key, converted the same way, as `GATE_APP_PRIVATE_KEY` in `.dev.vars`.

When a new version of a document is published as material, everyone who agreed before has until its deadline to agree to it, then a grace period, and still counts as agreed until grace ends. The deadline is fixed when the version is published, from the `resign_days` setting. Grace uses the `grace_days` setting as it is now, so changing it moves every grace period. Who has agreed is always worked out from the dates when it's asked. An hourly cron, the site's only one, stores each change with its audit log entry, a few people per run, deletes expired sessions, runs the gate's retries, check and purge, runs the security checks, and sends the alerts.

Admin alerts go to a private Matrix room on chat.pycal.org: an urgent ping when a close fails for good or PyCal Gate is removed or suspended on a repo, a quiet notice when a maintainer reopens a closed item or the gate is installed somewhere, and a daily summary. They carry counts and public repo and item links, never who opened an item. If the bot's token stops working, the cron stops sending, apart from one try a day, and the admin pages say so until a send works again. Alerts raised by a webhook are still tried at once, and `/admin/gate` has a button to send a test notice. An alert still unsent after `ALERT_MAX_AGE_MS` in `src/lib/matrix.ts` is dropped, since a late alert is worth little, apart from the security checks' alerts in `KEPT_UNTIL_SENT`, which wait until the room takes them. Alerts are off while any of `MATRIX_HOMESERVER`, `MATRIX_ROOM_ID` or `MATRIX_TOKEN` is unset, so local development needs none of them.

Hourly security checks compare the org's owners with `EXPECTED_OWNER_IDS`, and who can write to one watched repo, directly or through a team, with a baseline an admin accepted on `/admin/security`, taking the repos in turn so each is checked every day. The watched repos are the repos PyCal Gate registered and is installed on, plus `SITE_REPOS` in `src/config.ts` that it didn't. With more watched repos than a day has hours, some aren't checked every day, and `/admin/security` says so. Once a day they also check pending org invitations and the alert room's settings against `MATRIX_BOT_USER` and `MATRIX_EXPECTED_MEMBERS`; a day whose checks fail or don't all fit in a run tries again the next hour. A change to owners, write access or owner invitations pings the room, and going back to how it should be is only recorded; a change to the room shows on the admin pages instead. Only counts and hashes keyed by `CHECKS_HASH_KEY` are stored, never who. Changing `CHECKS_HASH_KEY` makes every repo's baseline differ, so each repo alerts until an admin accepts it again, and the owner and invitation checks alert once if they have anything stored. `/admin/security` runs every check on demand and shows who it found, to admins only. A check whose setting is unset is skipped, and the admin pages say so.

The public pages `/rules`, `/projects` and `/contact` explain the rules, show which repos close new items from people who haven't agreed, and give the address to write to. They're built from the `settings` table, the registered repos and their modes, and `src/config.ts`, so they match what the site does. The privacy policy is at https://pycal.org/privacy/, with a section on this site and PyCal Gate, and `/privacy` redirects there. Its retention periods come from `src/lib/privacy.ts`, and a test fails when the code changes one, as a reminder to update the policy. Every page links them in its footer.

Contributions to this repository follow the same Code of Conduct and AI policy.

## Deploying

Every push to `main` deploys through CI once the checks pass and the deploy is approved in the `production` environment. The job applies new database migrations, deploys with `wrangler deploy`, then checks the live site. Nothing deploys from a laptop.

The `production` environment holds the `CLOUDFLARE_API_TOKEN` secret and the variables `PUBLIC_ORIGIN`, `SIGN_IN_CLIENT_ID`, `JOIN_APP_CLIENT_ID`, `JOIN_INSTALLATION_ID`, `GATE_APP_CLIENT_ID`, `MATRIX_HOMESERVER` and `MATRIX_BOT_USER`, which the deploy passes to the Worker. The Worker's secrets, `SIGN_IN_CLIENT_SECRET`, `JOIN_APP_PRIVATE_KEY`, `GATE_WEBHOOK_SECRET`, `GATE_APP_PRIVATE_KEY`, `MATRIX_ROOM_ID`, `MATRIX_TOKEN`, `EXPECTED_OWNER_IDS`, `MATRIX_EXPECTED_MEMBERS` and `CHECKS_HASH_KEY`, are set once with `wrangler secret put` and survive deploys. `src/env.ts` lists which settings are variables and which are secrets.

Migrations only add things, so the code already running keeps working while a deploy is under way. A migration that has to remove or rename something says why on a `-- destructive-ok: <reason>` line, and none may ever touch the audit log, the anchors or the document versions. `migrations/0001_init.sql` never changes.

## License

[GNU Affero General Public License v3.0 only](LICENSE).
