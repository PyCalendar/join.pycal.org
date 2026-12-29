# How to change wording

Every sentence people read on join.pycal.org, and everything PyCal Gate writes on GitHub, lives in the YAML files in this folder. To change wording you only edit these files: no code.

## Which file has which page

| File                                                         | What it holds                                                                                  |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `site.yml`                                                   | What every page shares: the site's name, the menu, the footer and the error heading            |
| `pages/home.yml`                                             | The home page                                                                                  |
| `pages/join.yml`                                             | `/join`, where people agree to the rules, and the page a gate comment's link opens             |
| `pages/thanks.yml`                                           | `/thanks`, after agreeing                                                                      |
| `pages/status.yml`                                           | `/status`, a person's agreement                                                                |
| `pages/data.yml`                                             | `/status/data`, a person's data in plain words                                                 |
| `pages/withdraw.yml`, `pages/erase.yml`                      | Withdrawing an agreement, and deleting data                                                    |
| `pages/rules.yml`, `pages/projects.yml`, `pages/contact.yml` | `/rules`, `/projects` and `/contact`                                                           |
| `pages/agreements.yml`                                       | The pages that show each document                                                              |
| `pages/sign-in.yml`                                          | Signing in, when it goes wrong                                                                 |
| `pages/errors.yml`                                           | A page that doesn't exist, and one that broke                                                  |
| `lists/`                                                     | Short names used in many places: documents, kinds of item, modes, the rules a ban can be under |
| `github/gate-comment.yml`                                    | What PyCal Gate writes on GitHub. The owners approve changes.                                  |
| `log.yml`, `data-file.yml`                                   | How a person's data is explained to them. The owners approve changes.                          |
| `admin/`                                                     | The admin pages and the maintainers' alerts                                                    |
| `checks.yml`                                                 | The wording rules below. The owners approve changes.                                           |
| `contract.json`                                              | Which `{placeholders}` each text needs. Developers change this, not you.                       |

Each line is a key, a colon and the text:

```yaml
status:
  title: Your agreement
  resign: The rules have changed. Please agree to the new versions by {date} to keep contributing.
```

Change the text after the colon. Don't change the keys on the left: the pages look them up by name. Lines starting with `#` are notes about where the text shows.

## Quoting

Most text needs no quotes. Put the whole text in double quotes when it:

- starts with `{`, for example `"{item} is already open."`
- contains a colon followed by a space, for example `"{doc}: you agreed to version {version}."`
- contains a space followed by `#`, for example `"Ask in the #maintainers room."` Without quotes, everything from the `#` on is read as a note and cut from the text.

Inside double quotes, write a double quote as `\"`.

## Placeholders

Words in braces, such as `{date}` or `{item}`, are filled in by the page: a date, a link, a number. Keep every placeholder the text had, spelled the same. You can move a placeholder anywhere in the sentence. You can't add a new one: the page only fills in the ones it knows.

## The rules every text follows

- No digits. Numbers come from settings, through placeholders.
- Say "people who have agreed to the rules", never "members" or "membership".
- No em dashes. Use a full stop, comma or colon.
- None of the words listed in `checks.yml`.
- Button labels stay short, up to the length in `checks.yml`, so they fit on a phone.

## Checking your change

Open a pull request. The CI check reads every file and, if something's wrong, marks the line with a note saying what to fix, such as:

> content/pages/status.yml, line 6: `status.resign` no longer has `{date}`. The page fills it in here, so put it back somewhere in the sentence.

To see your change, open the pull request's **Checks** tab, choose **Preview**, and download the `preview` artifact at the bottom. Unzip it and open `index.html`: it shows every page at a phone's and a desktop's width.

To check on your own computer first, run `npm run check:content`. It takes a second and needs nothing else running.
