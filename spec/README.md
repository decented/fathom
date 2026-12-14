# Fathom — specification

Fathom is an offline-first place to plan and document projects and to build proof of the work. Children and adults run projects and to-dos, keep a Captain's Log and build a proof-of-work timeline; a family calendar keeps time for it. Everyone signs in with a Signet identity. Data lives on the family's devices, encrypted, and syncs through public relays and media servers the family chooses (an own backend later); Fathom runs no server of its own.

This folder is the single source of truth for the app. A developer reading only these files should be able to build it. Code that disagrees with the spec is a bug in one of them; fix whichever is wrong in the same change.


## Files

| File | Covers |
|---|---|
| [00-overview.md](00-overview.md) | Purpose, audience, v1 scope, visibility, later, non-goals, glossary |
| [01-identity-and-family.md](01-identity-and-family.md) | Sign-in, family record, adding children and guardians, child mode, coming of age |
| [02-device-bindings.md](02-device-bindings.md) | Device bindings, camera set-up with check words, removal; Signet device statements in mode 3 |
| [03-signing-and-batches.md](03-signing-and-batches.md) | Device-signed saves, identity-signed batches, ordering, revocation cut-off |
| [04-keys-and-encryption.md](04-keys-and-encryption.md) | Vaults, tiers, personal keys, device key delivery, media keys, recovery |
| [05-storage-and-sync.md](05-storage-and-sync.md) | Storage modes, local store, outbox, sync and repair, deletion, export and restore, own backend (mode 3) |
| [06-event-kinds.md](06-event-kinds.md) | Every event kind Fathom defines: tags, content, authority rules |
| [07-captains-log.md](07-captains-log.md) | Log entries, media, links to projects and to-dos, sessions |
| [08-projects-and-todos.md](08-projects-and-todos.md) | Projects, to-dos, deadlines, ticking from the log, habits |
| [09-calendar.md](09-calendar.md) | Family calendar, audiences, repeats, reminders, ICS export, log markers, community calendars, named calendars, private shared calendars |
| [10-timeline-and-portfolio.md](10-timeline-and-portfolio.md) | Proof-of-work timeline and portfolio |
| [11-question-tree.md](11-question-tree.md) | The built-in guided log that works with no AI |
| [12-ai-connection.md](12-ai-connection.md) | Optional AI: connections, presets, prompt layers, minimisation, safety, voice |
| [13-styles-and-language.md](13-styles-and-language.md) | Styles, age bands, message catalogue |
| [14-platform-and-stack.md](14-platform-and-stack.md) | Svelte 5, platform adapters, Android shell, desktop, notifications |
| [15-app-structure.md](15-app-structure.md) | First run, navigation, screens, settings |
| [16-conformance-tests.md](16-conformance-tests.md) | Tests the spec requires, collected in one place |
| [17-open-questions-and-upstream.md](17-open-questions-and-upstream.md) | What is still open, and what Fathom depends on upstream |

## Status labels

Each rule carries one of these where it matters:

- **Decided** — agreed in the design work. Change only with a new design decision.
- **Decided here** — a detail the design left to the spec. Change freely if the build shows a better choice, and update the spec in the same change.
- **Provisional** — depends on something outside Fathom (a Signet kind allocation, a backend's API, a library change). The text says what would change.

A rule with no label is decided.

## Conventions

- "MUST", "MUST NOT", "SHOULD" and "MAY" are used in the RFC 2119 sense where precision matters.
- Event kinds, tags and JSON field names are written `like_this`.
- Times: "wall time" means local date and time plus an IANA zone name. Unix timestamps appear only in Nostr's `created_at`, which Fathom never trusts for ordering or validity.
- Stored data and exports use style-neutral words (entry, timeline, to-do). Style words such as "voyage" appear only in the UI (see 13).
