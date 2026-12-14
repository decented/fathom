# 00 — Overview

## Purpose

Fathom helps a family, or a single adult, record what they do and plan what comes next. Its core is the link between **planning** (calendar, projects, to-dos) and **record** (the Captain's Log and the proof-of-work timeline built from it). A child who logs "finished the bridge model" can tick the to-do, mark the project step and see it on their timeline; their guardian sees the same entry on the family calendar as a marker on that day.

Fathom is built on three commitments:

1. **The family owns its data.** It lives on the family's devices first. Content is encrypted on the device before it leaves; relays and media servers the family chooses hold ciphertext only. A family can export everything to one file and restore it anywhere.
2. **Identity belongs to the person, not the app.** Everyone signs in with a Signet identity. Fathom creates no identity keys that need their own backup.
3. **It works without AI and without a network.** The built-in question tree guides a log entry with no AI. Every save works offline and syncs later.

## Audience

- **Parent-led families**: home-educating families and families in open-source communities. The whole family uses it: children log, guardians plan and review.
- **Professionals and self-improving adults**: a solo adult is a family of one, using the same model (work log, projects, CPD-style timeline).

## v1 scope

**Identity and family**
- Sign-in with a Signet identity only: My Signet (any adult or child), Signet Lite (fine for solo adults). See 01.
- Family set-up: children with birth month and year, one managing guardian, any number of extra guardians. A solo adult is a family of one. See 01.

**Record**
- **Captain's Log**: one stream per person. Entries hold text, photos, video and audio. Audio is always saved as a file; it is transcribed only through an AI connection that offers speech-to-text. The log is aware of the person's projects, to-dos and today's calendar events. An entry links to zero or more projects; the AI or the question tree suggests links and the person confirms. See 07.
- **Proof-of-work timeline and portfolio.** See 10.

**Planning**
- **Projects**: a child or a guardian can create one; a child can run several at once; each has a deadline that is hard, soft or none. See 08.
- **To-dos**: personal, optionally linked to a project; a guardian can add to a child's list; deadlines hard, soft or none; ticked from the log ("I did X") with a visible undo. See 08.
- **Habits**: things a person means to do every day or so many days a week; each day done is part of the record, shown as a matrix of days and a run of days or weeks. A guardian can set one for a child; only the person themselves ticks. See 08 §7.
- **Family calendar**: guardians create and edit events, each with a chosen audience; children view, don't edit. Named calendars as layers (09 §14), repeating events (a v1 subset), local reminders, ICS export of one's own view and one-off ICS import, log entries as day markers. See 09.
- **Capture**: a shared post, link, poster photo or `.ics` file becomes a draft event that a guardian checks before it is saved. Reading works without AI, and better with it. See 09 §12.
- **Community calendars**: a family follows up to 20 calendars (a home-ed group, a club). Their events show as a read-only layer, and one tap copies an event into the family calendar, or for chosen children. Posting publicly to a community comes after a safety ruling. Communities publish to relays they choose, so there is no central database. An adult can also share a named calendar by an encrypted code, which only people with the code can read. See 09 §13, §15.

**Guidance**
- **Question tree**: the built-in guided log, keyed by age band, spoken in the person's style. The primary path. See 11.
- **Optional AI**: per-person connections, paid for by the person (or the guardian, for a child). Off for each child until a guardian turns it on; opt-in for adults. See 12.
- **Three styles**: Captain's Log (ship's computer; the default for children), Journal (reflective coach), Work log (brisk, professional). Wording and AI voice only, never features. See 13.

**Data and platforms**
- Offline-first: each device holds a full copy of what its person may read; saves happen locally and sync later. See 05.
- Storage modes (05 §1): **this device only** (the default), or the family's choice of **public Nostr relays and Blossom media servers** for sync between devices; an encrypted export file as the safety net in every mode. Child media goes to a public media server only by the family's explicit choice, with a plain warning. An own backend the family runs or trusts (Wildbloom or a family box) comes later.
- Distributed as software families run themselves, never as a hosted service: an Android app (Capacitor), desktop apps for Windows, macOS and Linux (Tauri), and a self-host web bundle installable as a PWA. Desktop is treated as first-class. See 14 and the roadmap's "Distribution".
- Local notifications for reminders (calendar, deadlines, log nudges). No push in v1. See 14.

## Visibility

- A child's guardians see all of the child's entries, projects, to-dos and timeline. Privacy controls for older children are Later.
- An adult's entries are private by default. An adult can share a project with the family; entries linked to a shared project are then visible to the family for that project.
- Calendar events are visible only to their chosen audience (09), except in a calendar an adult chooses to share by code, which anyone with the code can read (09 §15).
- A child never receives a sibling's data. On a child's own phone and on a shared tablet this is enforced by encryption, not only by the UI (04, 02 §3); with an own backend, also by scoped reads. On a guardian's own phone, and on a family's single tablet in mode 1, where the guardian's profile holds every child's keys, it rests on the UI and the guardian's app lock, which is then mandatory.

## Later (not v1)

Parental controls (including locking a child's style), older-child privacy, "something happened" push notifications, on-phone and local-at-home AI models, on-phone transcription (v1.x), mirrors and a family's own backend box (v1.x), sharing outside the family (other than an encrypted calendar shared by code, 09 §15, and posting events to a community, 09 §13), collaborative projects, realtime voice, messaging, visual themes, and the rest of the old app's surface (events, map, groups, feed, resource catalogue).

## Non-goals

- **No Fathom server.** Fathom ships a client. Data syncs through relays and media servers the family chooses (05). The project runs nothing a family's device depends on: its shipped defaults point only at servers other people run (14 §10).
- **No identity of its own.** No passwords, no email accounts, no Fathom-held private keys for identities.
- **No social network.** Nothing is public by default; there is no feed and no follower graph.
- **No surveillance product.** Guardians see what a child writes (the visibility rule above), but Fathom does not track location, screen time or app use, and it raises AI "concerns" as gentle markers, not alarms (12).
- **No dark patterns.** No streak-loss shaming, no engagement nudges beyond the reminders a person or guardian sets. A habit's run of days is shown as something gained (08 §7); nothing ever says a run ended or a day was missed.
- **No features gated by style or by AI.** Every feature works in every style and without an AI connection.

## Glossary

| Term | Meaning |
|---|---|
| Identity | A person's Signet key pair (npub). Held by a remote signer; Fathom never sees the private key. |
| Persona | An identity a person uses in a particular app. A guardian's **Fathom key** is the persona they sign in to Fathom with. |
| Child | A dependant persona held in the managing guardian's My Signet, or later on the child's own phone. |
| Managing guardian | The guardian who signs the family record. Exactly one per family. |
| Extra guardian | Any other guardian named in the family record. |
| Device key | A key pair Fathom creates per person per device. It signs every save. |
| Signing session key | A separate key pair Fathom creates per person per device, used only as the NIP-46 client key, so that signer relays never see the device key (01 §2). |
| Binding | How Fathom knows a device key is a person's: a `device` fact written by a root holder's device, confirmed by the person's batches; in mode 3 also a Signet device statement (kind 30485) (02). |
| Fact | One signed, immutable event recording one change (create, edit, tick, delete). An item's state is folded from its facts. |
| Batch | An identity-signed event listing fact ids, chained to the previous batch (03). |
| Vault | A Dominion vault: the set of keys that decides who can read a person's content (04). |
| Tier | An audience inside a vault, e.g. "guardians" or "everyone in the family". |
| Epoch | One generation of a tier's key; rotation starts a new epoch. |
| Relays, media servers | Where the family's encrypted data syncs: public ones the family chooses, or later its own backend (05). |
| Style | Captain's Log, Journal or Work log: how Fathom words things (13). |
| Age band | ≤7, 8–11, 12–15, 16+/adult: what Fathom asks (13). |
| Connection | A person's AI settings: endpoint, key, model (12). |
