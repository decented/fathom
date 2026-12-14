# The day plan (spec 08 §8): what is built

## Built

- One fact type, `plan.block` (`src/lib/core/facts/`): one thing in a person's plan for a day. A habit also has an optional length and usual start, and `settings` an optional `today_hidden`.
- The view (`src/lib/views/day-plan.ts`): the plan for today, what is ready to add, what the day held, and the side-by-side places for things that overlap. Pure. It is not in the views barrel, so it is loaded with its screens and not at the start.
- The save requests (`src/lib/ui/plan/day-plan-requests.ts`): add, edit, remove, move, split.
- The screens (`src/lib/ui/today/`): `DayPlanSection.svelte` on Today, with `DayTray.svelte` (what is ready), `DayBlocks.svelte` (the time blocks), `DayBlockEdit.svelte` (one block) and `day-drag.svelte.ts` (dragging by mouse and finger).
- The parts of Today a person hides: `src/lib/ui/today/parts.ts`, set in Settings, Me (`TodayParts.svelte`).
- The day beside a new entry: `src/lib/ui/log/DayRecap.svelte`. `/log/new?project=<id>` starts an entry linked to that project.

## Who may do what

| | Owner | Guardian of a child owner |
|---|---|---|
| See the plan | Yes | Yes |
| Add, order, time, tick, split, take out | Yes | No |

## Tests

- `src/lib/core/facts/plan-block.test.ts`: field shapes and authority.
- `src/lib/views/day-plan.test.ts`: the plan, what is ready, what the day held, lanes, and what each action saves.
- `src/lib/ui/today/parts.test.ts`: hiding parts of Today.
- `test/e2e/day-plan.spec.ts`: the list, the time blocks by mouse and by finger, the hidden parts, writing it up, and axe in light and dark at desktop and phone widths.

## Known gaps

- Today only: no plan for tomorrow, and nothing is carried over.
- No reminder when a block starts.
- The AI and the question tree do not see the plan.
- A device on a build without the plan shows none until it is updated. Mixed builds are not supported (06 §3).
- Dragging has been tried in Chromium with a mouse and a simulated finger, not yet on a real phone.
