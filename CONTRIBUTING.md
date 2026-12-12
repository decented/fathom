# Contributing

Fathom is in early development and things change quickly. Issues are welcome: a bug report, a question or an idea. Please say what you did, what you expected and what happened, and which platform you used (web, Android or desktop).

## Licence

Fathom is under the MIT licence (see `LICENSE`). A contribution is accepted under the same licence: what you send in is licensed the way the project is licensed out. There is no contributor licence agreement to sign.

## How a change is checked

Node 22.13 or later (`engines` in `package.json`).

    npm ci
    npm run check

`npm run check` runs the message and type sync, the scrub gate, the core-globals and purity gates, the literals lint, the type check, `svelte-check` and the unit tests (`vitest`). It must pass.

Browser flows use Playwright: `npx playwright install --with-deps chromium`, then `npm run e2e:flows`. The README's Development section has the details, including the build you must restore afterwards with `npm run check:build`.

## The scrub gate

`npm run scrub` fails if a tracked file holds a home-directory path, a private network address, a key or secret, or a private term. Private terms (personal names and the like) come from a git-ignored `.scrub-local` file or the `FATHOM_SCRUB_TERMS` environment variable; without either, only the first group is checked. Personal names, home-directory paths and private details must never be committed, whether or not the gate would catch them. If the gate names a line, fix the line; do not bypass the gate. A push to main of the project's own repository must have the list (the workflow sets `FATHOM_SCRUB_REQUIRE_TERMS=1`, and the gate fails without it); a pull request and a fork are not required to have it, and the gate says so in its output. On main the gate runs after the push has landed, so there it reports a private term and does not stop one: run it before you commit.

## Where the documents are

The `docs/` folder holds the notes for each part of the app, and `docs/m5-release.md` covers the Android and desktop builds. The code cites a specification by chapter and section ("spec 09 §4"); the specification is in [`spec/`](spec/README.md).

Comments and documents in this repository cite short commit ids, "plan Task" numbers and review rounds. They point into the project's development history and build plan from before the source was published, which are not part of this repository. They are kept as a trail for the maintainers and can be ignored when reading.
