# 11 — Question tree

The question tree is Fathom's built-in guide for a log entry. It needs no AI, no network and no key. It is the primary path: AI (12) is an add-on to it, and when an AI session fails the tree takes over.

The tree's **content** (which questions, which branches) is keyed by age band; its **phrasing** comes from the person's style (13).

## 1. Shape of a session

A guided session runs these stages in order. Each stage may be empty.

1. **Opening.** One open question, rotating daily from the band's set (e.g. "What did you get up to today?"). If the person already has entries today, a "Today so far" panel shows them (collapsed) and the opening is chosen from a connection-seeking set instead ("Anything to add to today?").
2. **Branch.** The first answer is scanned for signals (§3). The strongest signal picks a branch of 2–3 follow-ups. Follow-ups may slot in a word from the answer (`{topic}`).
3. **Calendar.** For each calendar event the person can see that ended today and hasn't been asked about (at most 2, decided here): "How did {event} go?"
4. **To-dos.** For open to-dos due today or overdue (at most 3, nearest first): "Did you get to {to-do}?" with **Yes / Not yet / Skip** chips. Yes ticks it with undo (08 §5).
5. **Projects.** If the person has active projects: "Did you work on any of these?" with project chips and "Something new". Chosen chips become suggested links on the done screen; "Something new" offers to create a project there.
6. **Wrap-up.** One gentle question for the branch (e.g. after a difficulty: "Was there anything that went well?").
7. **Final.** "Anything else from today you want to remember?" If the person adds something, one follow-up on it; then the done screen (07 §3).

Interaction rules: one prompt at a time, earlier turns above, input always focused, no character limit, **Skip** on every prompt (moves to the next prompt, never ends the session), **Finish** and **Cancel** always visible.

## 2. Bands

Content per band (decided here; the catalogue holds the wording):

| Band | Session length | Answers | Notes |
|---|---|---|---|
| `b7` | Opening, at most one follow-up, to-dos (max 1), final | Big buttons with pictures for common answers ("made something", "played", "outside", "with friends", "felt happy / sad / cross"), plus voice, photo and typing | Questions can be read aloud (platform speech synthesis). "Writing for {name}" is on by default on a guardian's or shared device. |
| `b11` | All stages; 2 follow-ups per branch | Typing, voice, photo; short chip answers where the tree offers them | Plain words, short sentences |
| `b15` | All stages; 3 follow-ups per branch | Typing, voice, photo | Open questions; "what would you change next time?" |
| `adult` | All stages; 3 follow-ups per branch | Typing, voice, photo | Work, learning, outcomes, next steps; branch names differ (§3) |

## 3. Signals and branches

Signals are detected by keyword lists: case-insensitive, matching whole words or word starts, per locale. When several match, priority is:

**difficulty > making > curiosity > social/feelings > fallback**

Difficulty comes first because it is the signal most worth following up for the person and, for a child, most useful for a guardian to read later.

| Branch | Example signals | Follow-ups (gist) |
|---|---|---|
| Difficulty | hard, stuck, confused, couldn't, failed | What was tricky? Did you get past it? What would help next time? |
| Making | built, made, drew, wrote, coded, cooked, fixed | What were you making? How did it turn out? Finished, or carrying on? |
| Curiosity | found out, learned, surprised, wondered, didn't know | What made it interesting? Want to find out more? How might you? (only after a yes) |
| Social / feelings | fun, boring, with, friends, alone, excited, sad | What made it {fun/boring}? Who were you with? |
| Fallback | short answer, no signal | One thing that happened, even something small? Anything you made, tried or found out? |

For `adult`, the same structure with work-shaped branches (decided here): **Blocker** (difficulty), **Shipped** (making), **Learned** (curiosity), **People** (social), **Fallback**.

There is **no concern detection** in the tree (12 §6 explains why the AI's marker is AI-only). The tree never asks about worries, health or home life.

## 4. Data layout

- **Structure**: one data file (decided here: `src/lib/core/tree/tree.json`) describing, per band, the stages, branches, node ids, how many follow-ups to use, chip sets and which nodes take `{topic}`, `{event}` or `{todo}`. Code walks it; changing the tree means changing data, not code.
- **Phrasing**: catalogue entries `tree.<band>.<node>.question` with a variant per style (13 §5). The coverage test checks every node in the structure file has its messages in every style and shipped locale.
- **Signals**: keyword lists per locale and band (decided here: `messages/<locale>/tree-signals.json`). Not style-bearing.
- Rotation of openings uses the local date as the seed, so the same day gives the same opening on every device.

The [2026-10-18 content snapshot](../docs/m3-question-tree-content.md) records every shipped node, branch, gate, signal and exact style variant for reconstruction. Keep it synchronized when tree content changes.

The engine replays a frozen session context and its answers to find the next unanswered node. Calendar/to-do nodes include the item id, so asking about one item never consumes another item's prompt. A resumed session retains the exact question already displayed, even if the person's style or the catalogue changed since it was shown. Stable chip ids choose branches independently of their translated labels. Signals use Unicode word tokens, normalize curly apostrophes and match explicit words, phrases or word prefixes; they never match an arbitrary substring.

## 5. Output

A tree session produces an entry with `mode: guided_tree` and `turns` (07 §4): each prompt exactly as shown, and each answer verbatim (empty if skipped). There is no generated summary; the entry shows the answers under their questions. The title is empty unless the person types one on the done screen.

Typing followed by a chip preserves the typed answer, then the chip's displayed words on a new line. Selected project names are likewise retained as the answer; their suggested links are unselected on the done screen until the person explicitly selects them. Long answers are split at the wire's 10,000-code-unit turn boundary without splitting a surrogate pair or truncating text; the existing total-turn and content limits still apply at Save, and a failed Save retains the draft.

The encrypted entry draft also retains the frozen context, answers, current unsubmitted input, exact current question, project choices and suggestions. A damaged guide draft is refused and kept, rather than resumed with its answers dropped. Editing from the done screen or editing a saved entry opens its transcript: person turns are editable, and displayed questions stay unchanged.

To-do ticks are saved immediately on explicit Yes and cite the reserved entry id. They have a ten-second Undo action and untick controls on the done screen. Discarding the entry leaves its ticks in place; the discard dialog says so and lets the person return to untick first. Undo only applies while the current completed state still cites this entry.

**Build status, 2026-10-19:** the engine and guided editor are implemented for all four bands. The context currently includes the signed-in person's own due/overdue to-dos and active projects, plus today's own entries; it never borrows a guardian's selected child's context. Calendar context now uses the signed-in session's exact audience capability (09). Timed occurrences become eligible after their exact end instant on the context date; inclusive all-day events become eligible at the following local midnight. Qualified owner:item prompt/transcript nodes prevent cross-vault ID collisions; entry.event_ids stores raw32hex display metadata only. This person's live entries on the context date suppress already-asked qualified nodes, including skips. Frozen context and exact question wording still survive encrypted draft resume. Unavailable/over-limit calendar data does not block opening an offline guided session. The youngest band's Writing for option defaults on when a finished adult profile is present on this device; read-aloud is explicitly started by the person and uses browser speech synthesis when available.

## 6. Principles the tree follows

- One question at a time; follow what the person said.
- Plain language for the band.
- Never evaluate or grade; no praise words like "great job".
- If something was hard, be curious, not reassuring.
- Never invent details the person didn't say.
- Never auto-apply a link; ticks only on an explicit "Yes", with undo.
