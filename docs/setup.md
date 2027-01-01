# Set up a development environment

You need the Node.js version in `.nvmrc` and [pre-commit](https://pre-commit.com/), which checks files when you commit.

```sh
npm ci
pre-commit install
```

## See the pages

```sh
npm run preview
```

http://localhost:8788/preview lists every page in every state. Saving a file in `content/` or `src/` rebuilds the site, and a mistake in the wording shows in the browser with its file and line. Links and forms work as the person whose page you opened last. It needs no accounts or settings, and nothing you do in it reaches GitHub or the live site. To use another port, set `PORT`.

## Run the checks

| Command                 | What it does                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `npm test`              | Runs the tests in the Workers runtime with a local database                                      |
| `npm run check`         | Checks the code style and types, then runs the tests                                             |
| `npm run check:content` | Checks the wording                                                                               |
| `npm run screenshots`   | Takes a screenshot of every page on a phone and a desktop, and checks its accessibility and HTML |

To run one test file, add its name: `npm test -- join`. To look at fewer pages, add part of a page's name: `npm run screenshots -- status`.

The screenshots land in `preview/index.html`. They need Playwright's browser, which you install once:

```sh
npx playwright install --only-shell chromium
```

Playwright stops supporting older macOS versions over time. If it says yours isn't supported, use `npm run preview` instead, and let the pull request take the screenshots.

## Sign in with a real account

You only need this to work on signing in or on what the site asks GitHub. Create the local database, and do it again when there's a new file in `migrations/`:

```sh
npx wrangler d1 migrations apply DB --local
```

Put these in a file called `.dev.vars`, which git ignores:

```ini
PUBLIC_ORIGIN=http://localhost:8787
SIGN_IN_CLIENT_ID=
SIGN_IN_CLIENT_SECRET=
```

Both come from the [PyCal Sign-in](https://github.com/apps/pycal-sign-in) App, so ask an owner for a secret of your own. Then run `npm run dev` and open http://localhost:8787.

The admin pages also need the PyCal Join App's settings, and webhooks need PyCal Gate's. `src/env.ts` lists every setting and what it's for. Anything that isn't set is skipped or turned off, and the admin pages say so.

GitHub's private keys have to be converted before the site can read them:

```sh
openssl pkcs8 -topk8 -nocrypt -in <KEY_FILE>
```
