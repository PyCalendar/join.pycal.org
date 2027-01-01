# Contributing to join.pycal.org

Thanks for helping. This repo is the site at [join.pycal.org](https://join.pycal.org) and PyCal Gate, the GitHub App behind it. Everyone who contributes follows the [Code of Conduct](https://pycal.org/code-of-conduct/) and the [AI policy](https://pycal.org/ai-policy/).

## Change wording

1. Find the sentence in [content](content). [How to change wording](content/README.md) says which file has which page.
2. Edit the file on GitHub, or on your computer if you'd like to see the page while you write.
3. Open a pull request.

CI marks the line if something's wrong and says how to fix it. It also takes a screenshot of every page, so you and the reviewer can look before anything is merged.

## Change a page's look

Run `npm run preview` and open http://localhost:8788/preview. It lists every page in every state, such as an account that's banned or a form sent with a box left empty.

- Pages are in `src/routes/`, and the parts they share are in `src/views/`.
- The colors, fonts, and most styles are a copy of pycal.org's in `public/assets/pycal/`. Don't edit the copy, because CI refuses it. To take a newer one, run `node scripts/sync-pycal-assets.mjs <commit>` with a commit from pycal.org.
- Styles only this site needs go in `public/assets/css/join.css`.
- A new page or state goes in `scripts/preview/states.mjs`, so the preview shows it.

Every page has to work without JavaScript, with a keyboard, and on a phone. `npm run screenshots` checks each one for accessibility problems, broken HTML, and anything too wide for the screen.

## Change the code

[Set up a development environment](docs/setup.md), then read [how it works inside](docs/how-it-works.md). Before you open a pull request, run what CI runs:

```sh
npm run check:content
npm run check
```

Add a test for what you change, and update the docs when they no longer match.

## After you open a pull request

A maintainer reviews it. [CODEOWNERS](.github/CODEOWNERS) says who's asked about the wording. Merging to `main` starts a deploy, which waits for an owner's approval before it changes the live site.

## Questions

Open an issue or write to [team@pycal.org](mailto:team@pycal.org). Reports under the Code of Conduct go to that address too, not in an issue.
