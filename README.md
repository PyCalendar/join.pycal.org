# join.pycal.org

Contributor agreements for the [Python Calendaring Ecosystem](https://pycal.org).

People sign in with GitHub and agree to the pycal.org Code of Conduct, the AI policy and the contributor terms. New issues, pull requests and discussions in PCE repositories are open to people who have agreed. Anyone else's are closed with a short note pointing here.

It runs on Cloudflare Workers with a D1 database, on the free plan.

## Development

You need Node.js 26 and [pre-commit](https://pre-commit.com/).

```sh
npm install
pre-commit install   # line endings, whitespace and JSON/YAML checks on every commit
npm test             # tests run in the Workers runtime against a local D1 database
npm run check        # lint, typecheck and tests, as CI runs them
npm run dev          # local server with a local database
```

Signing in locally uses the PyCal Sign-in GitHub App, which accepts `http://localhost:8787/auth/callback`. Put its `GITHUB_CLIENT_ID`, a client secret as `GITHUB_CLIENT_SECRET`, and `PUBLIC_ORIGIN=http://localhost:8787` in a `.dev.vars` file, which git ignores.

The admin pages publish new versions of the agreements. They're open to the GitHub ids in `ADMIN_GITHUB_IDS` who also own the PyCalendar org. They read the documents' sources through the PyCal Join GitHub App, whose client id and installation id are `JOIN_APP_CLIENT_ID` and `JOIN_INSTALLATION_ID` in `wrangler.toml`. Its private key goes in `.dev.vars` as `JOIN_APP_PRIVATE_KEY`, in PKCS#8 form: GitHub's download is PKCS#1, so convert it first with `openssl pkcs8 -topk8 -nocrypt -in <KEY_FILE>`.

Contributions follow the [PCE AI policy](https://pycal.org/ai-policy) and the [Code of Conduct](https://pycal.org/code-of-conduct).

## License

[GNU Affero General Public License v3.0](LICENSE).
