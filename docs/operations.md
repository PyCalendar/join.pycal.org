# Run the live site

This is for the owners of the PyCalendar organization on GitHub.

## Open the admin pages

Sign in at https://join.pycal.org/login?next=/admin. You need to own the organization, have agreed to the rules, and have signed in recently. Everyone else sees "Page not found". If you see it too, GitHub probably didn't answer, so try again.

| Page                 | What you do there                                                   |
| -------------------- | ------------------------------------------------------------------- |
| Agreements           | Publish a new version of a document                                 |
| Gate                 | Choose what each repo does, add repos, and retry closes that failed |
| Security             | See who owns the organization and who can write to its repos        |
| People               | Answer a request about someone's data                               |
| Suspensions and bans | Propose, confirm, and record appeals                                |

To make someone an admin, make them an owner on GitHub and add their ID number to the `EXPECTED_OWNER_IDS` secret.

## Deploy

Merging to `main` starts a deploy. After the checks pass, it waits for approval in the `production` environment, then applies new migrations, deploys, and checks the live site. Nothing is deployed from a laptop.

To undo a change, revert it on `main` and approve the deploy.

## Settings

`src/env.ts` lists every setting and what it's for.

- **Variables** are in the `production` environment on GitHub. The deploy passes them on.
- **Secrets** are set with `npx wrangler secret put <NAME>` and stay when the site is deployed. The only secret on GitHub is `CLOUDFLARE_API_TOKEN`.

To replace a secret, create the new one, set it, check that the site still works, then delete the old one. Two of them need more care:

- **`BAN_PEPPER`:** set the old value as `BAN_PEPPER_PREVIOUS` first. Then move each ban to the new value on the bans page, and delete `BAN_PEPPER_PREVIOUS` when none are left. Keep a copy in the owners' password manager, because Cloudflare can't show it again.
- **`CHECKS_HASH_KEY`:** every repo alerts once after you change it, until someone accepts its writers again on the security page.

## GitHub Apps

| App                                                    | What it does                                                |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| [PyCal Sign-in](https://github.com/apps/pycal-sign-in) | Lets people sign in. It has no permissions.                 |
| PyCal Join                                             | Reads who owns the organization, and the documents' sources |
| PyCal Gate                                             | Comments on, closes, locks, and reopens items               |

`docs/apps/pycal-gate.json` records PyCal Gate's settings. Its webhook has to send JSON, because the site refuses forms sent from elsewhere.

### Add a repo

1. On the gate page, choose **Add a repo on GitHub**.
2. Under **Repository access**, pick the repo and save.
3. Back on the gate page, the repo is listed with everything off. If it isn't, choose **Refresh from GitHub**.

If pycal.org doesn't list the repo, the gate page shows an entry to paste into pycal.org's `_data/packages.yml`.

## Alerts

Alerts go to the maintainers' private room on chat.pycal.org. Urgent ones mention the whole room, and a summary of the day arrives just after midnight UTC. They have counts and public links, but never say who opened an item.

If the summary stops coming, look at the admin pages. They say when alerts are failing, which usually means the bot's token has to be replaced. The site tries once a day until a message gets through. Ordinary alerts that couldn't be sent for a few hours are dropped, and security alerts wait.

## Security checks

Every hour the site compares the organization's owners with `EXPECTED_OWNER_IDS`, and looks at who can write to one repo. It takes the repos in turn. Once a day it also checks pending invitations and the alert room's settings.

When who can write to a repo changes, look at the security page, which shows the accounts. If the change is right, accept it there. The site stores only counts and fingerprints, never names.
