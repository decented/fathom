# 13 — Styles, age bands and language

Two independent settings shape how Fathom talks to a person:

- **Age band decides *what* is asked.** It picks the question tree's content (topics, branches, follow-ups) and the AI's age layer.
- **Style decides *how* it is said.** It picks the words: UI names, question phrasings and the AI's voice.

An adult who picks Captain's Log still gets adult questions (work, learning, projects) in a ship's-computer voice. A six-year-old in Journal style gets simple questions in a coach's voice.

## 1. Age bands

Four bands:

| Band | Ages | Content in brief |
|---|---|---|
| `b7` | 7 and under | One short question at a time; concrete topics (what you made, played, saw, who you were with, how you felt); picture-led choices; voice and photo first, typing optional. |
| `b11` | 8–11 | Short questions with a follow-up; what you learned, made, found hard; simple project progress; a feeling check. |
| `b15` | 12–15 | Open questions; project steps and deadlines; what went well and what to change; interests and goals. |
| `adult` | 16 and over, and all adults | Work, learning, CPD-style reflection, projects, deadlines, outcomes, next steps. |

- A child's band is computed from the birth month and year in the family record, on each device, each day. The band changes on the first day of the birth month (decided here; the day isn't stored).
- Everyone not listed as a child in the family record is in `adult`.
- Band and **safety** differ for 16- and 17-year-olds: they get `adult` content but the minor safety layer (12 §5), which follows age under 18, not band.
- A guardian cannot override a child's band in v1 (that is Parental controls, Later).

## 2. Styles

| Style id | Name | Voice | Default for |
|---|---|---|---|
| `captain` | Captain's Log | The ship's computer: crisp, warm, a little playful; "Captain" as the form of address | Children |
| `journal` | Journal | A reflective coach: gentle, curious, unhurried | — |
| `worklog` | Work log | Brisk and professional: short, plain, outcome-focused | — |

**A style changes only:**
1. UI wording: names for the log, entries, the timeline, prompts and buttons that speak in the voice. Core vocabulary:

   | Neutral (stored) | `captain` | `journal` | `worklog` |
   |---|---|---|---|
   | log | Captain's Log | Journal | Work log |
   | entry | log entry | entry | note |
   | timeline | voyage | story | record |
   | start a session | Begin log | Start writing | New note |
   | session closing | "Log entry recorded, Captain." | "Thanks for sharing that." | "Saved." |

   (Closing lines are examples; the catalogue holds the real strings.)
2. The question tree's phrasings (11).
3. The AI style layer (12 §5).

**A style never changes** features, layout, navigation, data, the safety layer, what guardians see, or which questions are asked. There are no visual themes in v1.

## 3. Choosing and switching

- Children start in `captain`.
- Adults choose a style at first run (15), with a one-line sample of each.
- Anyone can switch at any time from settings, children included. A guardian lock is Parental controls (Later).
- Style is **per person and synced**: a field in the person's `settings` fact (06), so it follows them to every device.
- Each viewer sees their own style everywhere, including shared surfaces such as the family calendar and a child's timeline. A child's entry text shows exactly as written, whatever the viewer's style.

## 4. Stored data is style-neutral

Entries are "entries", the timeline is "timeline". Event kinds, field names, exports (05) and ICS (09) use neutral words. Switching style never rewrites stored data.

## 5. The message catalogue

Fathom uses **Paraglide** (compiled, type-checked messages) for every user-facing string, with style as a variant dimension alongside locale.

- **Source locale: `en-GB`** (decided here). Other locales are contributions; a locale ships when it passes the coverage test.
- Every user-facing string is a message id. No string literals in components (a lint rule enforces this, 16).
- Messages in the style-bearing namespaces (below) take a `style` input used as a selector; every other message is a plain string (decided here). The app calls messages through one thin wrapper that supplies the current person's style (and, for tree and AI messages, band), so components never pass it by hand.
- **Style-dependent words** (decided here): any message that names log items, the log or the timeline must be in a style-bearing namespace, so a Work log reads "notes" where a Journal reads "entries". A test checks plain messages for those words.
- **Style-bearing namespaces** (decided here): `log.*`, `entry.*`, `timeline.*`, `prompt.*`, `tree.*`, `ai.style.*`, `session.*`. Every message in these MUST have an explicit variant for each of `captain`, `journal`, `worklog`.
- `timeline.portfolio`, `timeline.portfolioMake` and `timeline.portfolioNone` carry the style word ("Voyage portfolio", "Story portfolio", "Portfolio"); the rest of the portfolio screens are plain and call a portfolio's notes "comments".
- **All other namespaces** (buttons like Cancel, settings labels, errors) MUST have exactly one catch-all variant. This stops a plain string from being accidentally styled and keeps translation work small.
- Question-tree phrasings are catalogue entries keyed `tree.<band>.<node>.<part>` (11). AI style layers are `ai.style.<task>` entries.
- **Coverage test** (16): the build fails if any message in a style-bearing namespace lacks a variant for any style, in any shipped locale, or if any other message has more than the catch-all.

New styles and new languages are therefore data, open to contributors: a new style is a new selector value plus its variants; nothing in the code branches on style id.
