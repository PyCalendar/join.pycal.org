# join.pycal.org

Where people agree to the PyCalendar rules before they contribute.

Part of the [Python Calendaring Ecosystem](https://pycal.org).

[![CI](https://github.com/PyCalendar/join.pycal.org/actions/workflows/ci.yml/badge.svg)](https://github.com/PyCalendar/join.pycal.org/actions/workflows/ci.yml)
[![License: AGPL-3.0-only](https://img.shields.io/badge/License-AGPL%203.0--only-blue.svg)](LICENSE)

People sign in with GitHub, read the [Code of Conduct](https://pycal.org/code-of-conduct/) and the [AI policy](https://pycal.org/ai-policy/), and tick a box for each. After that they can contribute to every PyCalendar project.

PyCal Gate, a GitHub App that's part of this site, looks at new issues, pull requests, and discussions in PyCalendar repos. Each repo chooses what it does with items from people who haven't agreed: nothing, count them, or close them with a comment that links here. [How it works](https://join.pycal.org/rules) explains the rules, and [Projects](https://join.pycal.org/projects) shows what each repo chose.

## Change the wording

Every sentence on the site is in the YAML files in [content](content/README.md). You don't need to touch any code, and you can do it all in GitHub's editor.

## Run it

You need the Node.js version in [.nvmrc](.nvmrc).

```sh
npm ci
npm run preview
```

Open http://localhost:8788/preview for a list of every page in every state someone can see it in. The people and the data are made up, and a page updates when you save a change and reload it.

## Documentation

- [Set up a development environment](docs/setup.md)
- [How it works inside](docs/how-it-works.md)
- [Run the live site](docs/operations.md), for owners

## Contributing

See the [contributing guide](CONTRIBUTING.md).

## License

AGPL-3.0-only. See [LICENSE](LICENSE).
