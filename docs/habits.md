# Habits (spec 08 §7): what is built

## Built

- Two fact types, `habit` and `habit.check` (`src/lib/core/facts/`): the registry, the authority rows, the field shapes and the export coverage list. A check is one day a habit was done, a fact of its own, so each day is signed, batched and timestamped like any other fact.
- The view (`src/lib/views/habits.ts`): a person's habits in use and stopped, today, this week, the run still going, the longest run, the last seven days and the matrix of the last 16 weeks. Pure: the clock and the first day of the week are parameters.
- The save requests (`src/lib/ui/plan/habit-requests.ts`): new, edit (changed keys only), stop and start again, delete, and a day done or taken back.
- The screens: Habits at `/plan/habits`, linked from Plan (`HabitsScreen.svelte`, `HabitCard.svelte`), and a Habits section on Today, there from the start.
- An optional length and usual start time, used when a habit goes into a day (`docs/day-plan.md`).
- Runs: days in a row for a habit done every day, weeks in a row for a habit done fewer days a week. A run is shown from two upwards. Nothing says a run ended or a day was missed.

## Who may do what

| | Owner | Guardian of a child owner |
|---|---|---|
| Make a habit | Yes | Yes |
| Edit, stop, delete | Yes, unless a guardian set it | Yes |
| Mark a day done, take it back | Yes | No |

## Tests

- `src/lib/core/facts/habit.test.ts`: field shapes and authority.
- `src/lib/views/habits.test.ts`: runs, the days drawn, and the list for an adult, a child and a guardian.
- `src/lib/ui/plan/habit-requests.test.ts`: what each action saves.
- `test/e2e/habits.spec.ts`: the whole flow in Chromium, a guardian viewing a child, and axe in light and dark at desktop and phone widths.

## Known gaps

- No reminders for a habit, and no freeze or pass that carries a run over a missed day.
- A check is done or not done: no number with it (how many, how far, how long).
- Habits are not on the timeline, in portfolios or in the evidence file, though their facts are covered by batches like any other.
- The AI and the question tree do not see habits, and the log cannot tick one.
- An adult's habits are private: they cannot be shared with the family or linked to a project.
- A device on a build without habits refuses both fact types and shows none until it is updated. Mixed builds are not supported (06 §3).
- Changing how often re-reads every past week against the new number.
- No run on a real phone yet: local unit tests and Chromium only.
