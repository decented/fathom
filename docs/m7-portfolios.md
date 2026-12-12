# M7 part 1: portfolios and the readable document

Spec: 10 §3 (output 1), 06 §4 (portfolio row), 13 §2 and §5 (style words), 15 §7 (routes). Not here: the evidence bundle itself (10 §4; a portfolio only hands its selection to that screen, below), `/verify` (10 §5), OpenTimestamps and the "Anchored" state. A portfolio carries no proof, and the document says so.

## The fact

`portfolio` is an exact shape (`EXACT_SHAPE_TYPES`, `src/lib/core/facts/fields.ts`, written with its own small helpers beside the feature-shape table, so the other types' rules are untouched; create and edit rules are those of 06 §4):

| Key | Rule |
|---|---|
| `title` | required, 1-200 characters |
| `date_from`, `date_to` | required, real calendar dates; `date_from` is not after `date_to` |
| `items` | required, at most 500 item ids (32 hex), each once; the chosen order |
| `notes` | optional `{ overall?: at most 4,000, items?: item id to at most 2,000 }`; no other keys; its item ids are in `items` |
| `include_media` | optional map item id to boolean; its ids are in `items` |

An unknown key refuses the fact. The portfolio check reads the whole `set`, which is how "from not after to" and "ids inside `items`" are judged. `null` clears `notes` or `include_media` in an edit and is refused anywhere else. "From not after to" and "keys inside `items`" are judged where one set carries both sides (always in a create); an edit that changes one side alone is judged by its own keys, so a later edit can leave a stray map key behind. The document ignores strays (`portfolioFields`), and the builder always sends notes and switches that fit the list.

The shared date, hex and feature-shape code of `fields.ts` and `wall-time.ts` is exactly as before portfolios (consensus code is not refactored here). Author: an adult for their own timeline; for a child the child or any guardian. Tier: `own` for a child, `private` for an adult (the authority row, unchanged).

## Views (`src/lib/views/portfolio.ts`)

Pure. `portfolios` (a person's list, newest first, with the buttons the viewer has), `portfolioDetail`, `portfolioChoices` (what the builder offers: the timeline's entries, projects once, and done to-dos; never removed positions; dated as the timeline dates them), `choicesInDates` (the "everything in these dates" set, oldest first, a project counting by any of its timeline dates), `portfolioDocument` (the readable document), `portfolioProofSelection` (the selection a portfolio hands to the evidence file screen).

`portfolioDocument` keeps the chosen order. Each item has its date, title, words or guided answers and summary (entries), description (projects) or notes (to-dos), project names, the person's comment, and its photos only when `include_media` is true for it (photos only, never audio or video). An item this device can't show is left out and counted (`leftOut`): deleted, a to-do no longer done, someone else's, not yet synced here, or unreadable by the viewer. The notice says only that these items can't be shown on this device, never that they no longer exist.

## Screens (`src/lib/ui/timeline/`)

- `PortfolioPanel.svelte`: the list on the Timeline screen (loaded after the timeline with a dynamic import), a link to make one, and Edit and Delete where the viewer may. Delete asks first and removes only the selection.
- `PortfolioBuilder.svelte`: title and dates; "Select everything in these dates"; pick items by checkbox; the chosen list in order with Up, Down and Remove buttons (no dragging), a comment per item, an "Include its photos" checkbox for items that have photos (off by default) and an overall comment. Saved through `PlanActions.run` and `saveMany`, like the Plan screens (`portfolio-requests.ts` builds the requests). Needs a title, both dates in order and at least one item. An edit keeps every item already in the portfolio, including ones this device can't offer or show (a to-do not ticked, an item not synced here yet): they appear as "can't be shown on this device" rows with Up, Down and Remove, and a notice counts them. They go only when the person takes them out, so a title-only edit never changes `items`. `?portfolio=new&owner=` is checked like the Timeline's link: an adult makes portfolios for themselves, a child's is made by the child or a guardian; otherwise the screen says not found.
- `PortfolioDocument.svelte` with `portfolio-print.css`: title, the person's name, the dates, the items, a Print button (`window.print()`). Photos are decrypted on this device like everywhere else. One line says the page is not proof: it can't by itself show, in a way others can check, when anything was made or who made it.
  The page also has, on screen only (in `data-noprint` with Print and Edit), a link "Make an evidence file from this portfolio" to `/timeline?proof=<portfolio id>&owner=<pubkey>` (spec 10 §3 output 2). Nothing is made on the portfolio page itself.
- `PortfolioRoute.svelte` chooses between the three by the Timeline route's query.

## Handing the selection to the evidence file screen

`portfolioProofSelection(snap, owner, id, viewer, tz)` gives `{ title, items, leftOut }` or null for a portfolio that is not there. `items` are the portfolio's items in its own order, each `{ item, type, title, date, showText: true, includeMedia }`: text on for every item (the person can switch any off on the screen), and `includeMedia` true only for an entry that the portfolio's `include_media` map names. An item the evidence file screen would not list for this person (the builder's own offer: an entry, a project, a to-do that is done; deleted, a to-do no longer done, not here yet, or someone else's are not) is not in `items` and is counted in `leftOut`, so the count is the readable document's. `ProofExport.svelte` reads it when the Timeline's `proof` query has a value (see `docs/m7-evidence-bundle.md`); the portfolio's own notes and order are not part of the file.

## Decisions made while building

1. **No new route.** Each route adds a node to the app's route table, which is in the first-load JavaScript, and the desktop budget had 22 bytes left (249,978 of 250,000). One `/timeline/portfolio/[id]` route cost 34 bytes, three cost 91. The screens are therefore opened with a query on the existing `/timeline` route: `/timeline?portfolio=new`, `/timeline?portfolio=<id>` (the document), `/timeline?portfolio=<id>&edit`, each with `&owner=<pubkey>` when it is not the person being viewed. Spec 15 §7 lists `/timeline/portfolio/[id]`; see the spec-change note. The screens themselves are one lazy chunk.
2. **`fields.ts` is in the first load.** The validator cannot be lazy (every receiver must decide the same). The portfolio shape is written beside the existing code with its own helpers; nothing else in `fields.ts` or `wall-time.ts` changed. The desktop first-load figure is 249,246 bytes gzipped (budget 250,000).
3. Photos are shown whole (`contain`), at most 20 rem wide, so a printed page keeps each photo's shape.
4. A project is a choice once and is dated by when it started; "everything in these dates" takes it if any of its timeline dates falls in the range.
5. "Comment" is the word in the interface for a portfolio's `notes`, because "note" is a style word (13 §2) and these messages are not style-bearing.

## Known gaps

- Editing the list in one edit and the maps in another can leave stray map keys (above). Harmless to the reader.
- A portfolio of more than a few hundred items with many comments can exceed the 262,144-character fact cap; the save then fails with the usual "too large" message. The builder does not warn beforehand.
- Photos not yet on this device show "on another device" in the document; the print is made from what is here.
- The portfolio lives in one tier and is not shared with anyone; "showing it to someone" is by printing or saving as a PDF. The evidence bundle (10 §4) is part 2.
- Moving items is by buttons only; there is no drag handle.

## Tests

`src/lib/core/facts/fields.test.ts` (shape), `src/lib/views/portfolio.test.ts` (list, choices, document: order, photos, left-out items), `src/lib/ui/timeline/portfolio-requests.test.ts` (what the builder saves), `test/e2e/portfolio.spec.ts` (make one from the Timeline, open the document).
