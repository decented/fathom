# 08 — Projects, to-dos, habits and the day plan

Projects and to-dos are the planning half of Fathom. The log (07) is where they meet the record: an entry links to projects, and saying "I did X" ticks a to-do. Habits (§7) are the things a person means to do again and again.

## 1. Deadlines (shared by both)

A deadline is one of:

| `deadline.kind` | Meaning | Calendar (09) | Reminders |
|---|---|---|---|
| `hard` | Must be done by then | Drawn prominently | The day before and the morning of the day |
| `soft` | Aim for then | Drawn faintly | The morning of the day |
| `none` | No date | Not drawn | None |

A dated deadline is `{ kind, date }` with an optional `time` and IANA `tz`. Without a time it means "by the end of that day" in the owner's zone. For a timed deadline with a known zone, Plan and Today group and display it on the same local day as Calendar. Editing preserves the original wall time and zone. Overdue items are shown as overdue, never with shaming language or colour alarms.

## 2. Projects

A project is something a person is working on over time: a model bridge, a novel, a certification.

**Fields** (`project` fact, 06):

| Field | Notes |
|---|---|
| `project_id` | Random id |
| `title` | Required, ≤ 120 characters |
| `description` | Optional |
| `owner` | The person whose project it is (their pubkey) |
| `deadline` | §1 |
| `status` | `active`, `done` or `archived` |
| `shared` | Adults only: `true` shares the project with the family (§4) |

`created_by` and the change history come from the facts themselves (06), not from fields.

**Who may do what:**
- A child or a guardian can create a project for the child. A child can run several at once.
- An adult creates their own projects.
- The owner and the owner's guardians may edit, mark done, archive or reopen it. A guardian may delete a child's project (05 §7); deleting a project never deletes its linked entries, which simply lose the link.

**Screens:**
- Project list: active first (nearest deadline first, then most recent activity), then done, then archived. Each card shows title, deadline, linked-entry count and last activity. On Plan, in the person's own space, a "Shared with you" list follows it: other members' projects with `shared: true`, each showing who shared it, in the same order and groups, opening the read-only project page; hidden when empty (decided 2026-11-10; a two-adult phone run found no way to reach a shared project).
- Project detail: description and deadline at the top, then the project's open to-dos, then a reverse-chronological list of linked log entries. It's a record of work, not a task board. At its foot, when the project holds words it doesn't show, a line that opens them (06 §3 "Other wording on screen"; decided 2026-12-25).
- "Mark done" asks for nothing; the next log session may ask how it went (11).

**Not in v1:** fork and merge, automatic dormancy, skill roll-ups, AI-proposed projects from recurring topics, collaborators.

## 3. To-dos

A to-do is one thing to do, owned by one person.

**Fields** (`todo` fact, 06):

| Field | Notes |
|---|---|
| `todo_id` | Random id |
| `title` | Required, ≤ 200 characters |
| `notes` | Optional |
| `owner` | The owner's pubkey |
| `project_id` | Optional link to one of the owner's projects |
| `deadline` | §1 |

Done state is not a field; it is folded from `tick` and `untick` ops on the to-do (06 §4), each optionally citing the log entry that caused it. The later by fact order (05 §3) wins.

**Who may do what:**
- A person adds to-dos to their own list.
- **A guardian may add to a child's list.** The to-do shows "Added by {guardian's name}".
- The owner may tick and untick any to-do on their list.
- Edit and delete: the creator and the owner's guardians. A child may edit and delete to-dos they created, but not ones a guardian added (decided here). Once a guardian has written a `create` for a child's to-do (including re-issuing it), it counts as a guardian's to-do from then on.

**List screen** (decided here): groups Overdue, Today, This week, Later, No deadline; within a group, by deadline then by creation. A quick-add field at the top (title, then optional deadline and project). "This week" is the calendar week starting on Monday, or on the day the device setting names (decided here). Done items stay visible under a collapsed "Done" section for 7 days from the tick's time (its `at` if present, else its signed time), then move to history (still stored, still on the timeline; never purged).

Quick add clears a successful submission and restores the hard deadline default only if the fields still match what was submitted. Changing the person starts a separate form.

**Other wording** (decided 2026-12-25): a to-do that holds words it doesn't show has the line of 06 §3 "Other wording on screen" at the foot of its own page and of its edit form; a row in a list has none. Plan says above its lists, in one line, when something taken back is still shared (06 §3). The question before deleting a to-do or a project that holds other wording says that it goes too. A tick in the view reads "Marked done on {date}" or "Marked not done on {date}".

An open to-do edit form survives its row moving to another group, and closes on a successful save even when the save itself moves the row (decided 2026-11-10, review round; as built after an independent review in November 2026). Project and to-do edits write only the fields the person changed since the form opened (07 §6).

**Not in v1:** recurring to-dos, manual priority. (Habits are §7; the plan for today is §8.)

## 4. Visibility

- A child's projects and to-dos live in the child's vault: the child and all their guardians can read them.
- An adult's projects and to-dos are private by default (their personal tier, 04).
- An adult may set `shared: true` on a project. The project, its to-dos, and the entries linked to it are then written under the adult's `family` tier, so the family can read them, except those that the person keeps private (below). Sharing moves each existing item: a fresh `create` with its current fields under `family`, then a purge of its old events (05 §7). Unsharing moves them back to `private` the same way; family members keep what they already had. It ends every share it knows of: when two devices had shared the project at once, the one that lost goes too, and what only that one held is kept in private, in the list of what the item left out (05 §7). A share that comes from another device only afterwards is found, and the person can end it with one press (06 §3 "Still shared"). A done to-do moved this way gets a fresh `tick` signed now that carries the original tick's time in its `at` field (06 §4), so its done window and timeline date don't change. A re-issued project `create` (share or unshare) likewise carries the original start and the newest 100 status times, as a re-issued tick carries `at` (06 §4; decided 2026-11-10, review round). Its `created_at` is never backdated, because relays may refuse old events (decided here). An entry linked to both a shared and a private project lives under `family`, unless the person keeps it private. Taking a project back never gives anybody anything: an entry that is linked to another shared project as well stays where it is, shared or private. An item shows, edits and moves only what its present tier holds (06 §3 "What an item shows"): words written in private on another device while the item was being shared stay with the person.
- **The question** (decided 2026-12-25): nothing a person wrote becomes readable by more people without a press on a button that names them. Before a save gives readers to something that exists and that they couldn't read, Fathom asks "Share this with {names}?", for a project "Share {title} with {names}?". It is one question for all of these. "This" is what the person is looking at; when something else would go, the question has its title.
  - It names every person who is new, children included, never only "the family". Everything else that goes along is one line with its number, which opens the titles.
  - It shows in full what the person may not have seen here: a change made on another of their devices after the item's last move that doesn't have the mark `on` (06 §3), so from an older Fathom, and what another device changed since the form was opened. Only what would really go is shown. For a changed date of a series, see 09 §3.
  - The answers are "Share" and "Keep it private". Nothing is written before "Share". For a link to a shared project, "Keep it private" saves the link and leaves the item private. For a new thing it goes back to the form with nothing lost, and for a project it changes nothing.
  - When everybody named can read the thing already, because another device shared it or somebody joined while a form was open, only the new words are at stake. Then it asks "{names} can read this now. Save your changes for them too?", with "Save" and "Go back". Events and named calendars, which the guardians read in any case, never offer to keep anything private: their second answer is always "Go back". Closing the question always goes back and saves nothing.
  - A press counts only for what is on the screen. When the words or the readers change while the question is open, it says "This changed while you were looking." and shows the new state; a press for the earlier one saves nothing and the question comes again. For one second after that "Share" can't be pressed. A question with nobody to name is never shown. The save itself checks the record and the facts of every item once more, so nothing can come between.
  - A form remembers who could read its item when it was opened, or who it said would read a new one, and so does the draft of it (07 §7). When somebody new can read it by the save, because another device shared it or its project meanwhile or because a person joined, the save asks.
  - It isn't asked for something new: a form says beside its field who will read it, and the question comes only when that has changed before the save. Nor is it asked for taking back, or for a change whose readers stay the same.
  - In a child's own space nothing is asked, of the child or of a guardian: the guardians always read it, and the page says so.
  - It covers a person's own things. Somebody who joins the family is given what is shared with the family (04 §5): that is the press that adds them. A calendar shared by link has its own words (09 §15).
- **Private things in a shared project** (decided 2026-12-25): an entry or a to-do linked to a shared project can be private, because the person kept it so or because another device wrote it while the project was being shared. It moves to the family only by the question. An edit of it, whatever it changes, stays private and asks nothing; linking it to a further shared project asks. The project's page marks it "Only you" in its list, but not while a version of it is still shared (05 §7). Its page, and a to-do's row when it is opened, says "Only you can read this.", unless others had it before, and has the button "Share it with {names}", which asks the question and then gives them this one thing. While a to-do's form has changes that aren't saved, the button isn't there: it gives what is saved, and that has to be what is on the screen. What another device changed since the form was opened is shown in the question. When the project is taken back on another device while the question is open, the question closes, nothing is given, and it says "This project isn't shared any more, so nothing was shared."
- **Known limit: a deletion that crosses a share.** A person can delete a private thing on a device that doesn't know yet that another of their devices has shared it. The deletion is written in private, so the family can go on reading the shared copy, and the owner's app can't end that yet.

## 5. Ticking and linking from the log

- **Linking an entry to projects:** the person picks projects on the entry (a picker with "New project"). The question tree or the AI may *suggest* links; suggestions are shown unticked and need a tap. Nothing links silently.
- **Ticking a to-do from the log:** when the person says they did something (answering the tree's "Did you get to …?" with yes, or the AI's `suggest_ticks`), Fathom ticks it at once and shows an undo toast for 10 seconds, plus a "Ticked: …" line on the entry's done screen that can be unticked until the entry is saved. The tick fact cites the entry.
- **Context for the log:** the tree and the AI see the titles of the person's active projects and open to-dos (12 §7). They never see a sibling's.

## 6. Reminders and calendar

Deadlines of projects and to-dos are drawn on the calendar (09 §1) and remind as in §1. A child's device reminds the child; a guardian's device also reminds the guardian about each child's **hard** deadlines (decided here: soft deadlines of children don't remind guardians).

## 7. Habits (decided 2026-12-14, owner)

A habit is something a person means to do again and again: a language lesson, brushing teeth, 50 push-ups, a bike ride. It is not a to-do. A to-do is done once and leaves the list; a habit stays, and what matters is the days it was done, seen over time.

**Fields** (`habit` fact, 06 §4): `title` (1–120), `owner`, `per_week` (1–7: how many days a week the person means to do it; 7 is every day, 1 is once a week) and `status` (`active` or `archived`). Two more are optional: `minutes`, how long it usually takes (the form starts at 15), and `start`, when it usually starts. They are used when the habit goes into a day (§8). A habit sits in its owner's own tier (a child's `own`, an adult's `private`) and is never shared with the family in v1.

**A day done** is a `habit.check` fact of its own, `{ habit_id, date }`, in the same tier. So each day is signed, batched and timestamped like any other fact (03): the days are part of the record, not a counter. `date` is the person's own calendar day. A day may be filled in afterwards; the fact's signed time still says when it was written. A day can never be marked ahead (06 §4). Taking a day back tombstones its check. Two devices that tick the same day while apart leave two checks, which count as one day; taking the day back removes both.

**Who may do what** (06 §4):
- The owner makes their own habits. A guardian can set one for a child.
- Edit, stop and delete follow the to-do rule (§3): an adult's are the owner's; a child's are a guardian's always, and the child's only while no guardian wrote its create. A habit a guardian set shows "Set by {guardian}".
- **Only the owner marks a day done or takes it back.** A guardian sees a child's days and never ticks them.

An edit of a habit, or of a block of the day (§8), writes only what the person changed since the form opened, so a change made on another device meanwhile stays (§3); a portfolio is edited the same way (10 §3).

**Stopping.** `status: archived` stops a habit: it leaves Today, takes no new days and keeps the days it has, folded away under "Stopped" where it can be started again. Stopping says "Stopped: {title}", with Undo for ten seconds. Deleting is a tombstone (05 §7); the habit and its days are no longer shown.

**Runs (streaks).** A run is shown as something gained, and is the owner's ruling of 14 December 2026: streaks matter to people who want them, and nobody is shamed.
- A habit done every day counts **days in a row**. The run reaches today, or yesterday while today is still open, so a day not yet done never ends a run before the day is over.
- A habit done fewer than seven days a week counts **weeks in a row** that reached its number. The run reaches this week once it has reached the number, else last week. Weeks are calendar weeks from the person's first day of the week (§3). The number is the habit's number now, applied to every week, so changing it re-reads the past.
- A run is shown from two upwards ("12 days in a row"), with the longest run when that is longer. **Nothing says a run ended, a day was missed, or how long ago.** A run that has ended is simply not shown; the days stay.

**Screens.**
- **Habits** (`/plan/habits`, linked from Plan): a new-habit form (what, how often, how long, and an optional usual start time), then each habit in use, in the order it was made, so a row never moves when it is ticked. Each shows a round tick for today, how often, "{done} of {n} this week" for a weekly habit, the run, the count of days done, the last seven days as seven buttons (each marks that day done or takes it back), and a matrix of the last 16 calendar weeks, one column a week. Stopped habits follow, folded away.
- **Today** lists the habits in use above the day's events, each with today's tick and its run, and a link to all habits. The section is there before the first habit exists, with a line on what it is for and "Add a habit" (owner, 2026-12-14: it could not be found), and for a guardian viewing a child, who can set one.
- For a guardian viewing a child, the tick and the day buttons are not offered: the same days are shown, read only.

**Not in v1:** reminders for a habit; freezes or passes that carry a run over a missed day; a number with each day (how many, how far, how long); habits on the timeline, in a portfolio or in an evidence file; habits in the AI's context or ticked from the log; sharing a habit with the family; linking a habit to a project.

## 8. The day plan (decided 2026-12-14, owner)

The first thing in a day is to work out what to do in it. "Your day" on Today is where a person does that: they pick from their habits, to-dos and projects, add things like lunch, and put it all in order. It is one plan with two ways to see it, because some people work from a list in order and others from blocks of time.

**Fields** (`plan.block` fact, 06 §4): one thing in the plan for one `date`. `kind` says what it stands for; a habit, to-do or project is named by `ref_id` and shows its name as it is now; anything else has its own `title`. `start` is a wall-clock time, and without one the thing is for any time that day. `minutes` is how long; when absent it is the habit's own length, else 15 for a habit, 30 for a to-do, 60 for project time and 30 for anything else. `order` is the place among the things with no time. It sits in its owner's own tier, as a habit does, and is never shared with the family.

**Planned is not done.** A block never says a thing was done. A planned habit is done when its day is ticked (§7) and a planned to-do when it is ticked (§3), wherever that happens. Only project time and things with a title of their own carry `done`.

**Who may do what.** Only the owner plans their day. A guardian sees a child's plan and changes nothing in it.

**What is ready to add.**
- A habit done every day, until it is planned or done today.
- A habit for so many days a week, while any are left this week, with the count in words: "{planned} planned, {done} done this week, {left} to go". Planning one takes it off what is left; it goes into a day once.
- To-dos due or overdue, then the other open ones, until they are planned.
- Active projects, as often as wanted: time for a project is meant to be easy to set aside, in as many pieces as it takes.
- Lunch, Break, or anything typed.

**As a list.** Things with no time in the person's order, moved with up and down buttons; then things with a time, earliest first.

**As time blocks.** Things with no time at the top, with the day's all-day events; below them the whole day, with the calendar's events drawn in and not movable. Habits ready to add wait above it. A thing is dragged onto the day to start at the nearest quarter of an hour, and back to the top to lose its time. A mouse may take it anywhere; a finger takes it by its grip, so the page still scrolls. Every drag has an equal without dragging: Add, and the start time in the form (WCAG 2.5.7). Things at the same time are drawn side by side. The choice of list or time blocks is kept on the device (05 §4, `day-plan-mode`).

**Changing a block.** Its time, its length and, for a thing with its own title, its title. "Split in two" cuts it into two pieces, one after the other, so something else can go in the middle; a habit is one thing a day and is not cut. "Take out of your day" tombstones the block and leaves what it stood for alone. A habit planned on two devices while apart is shown once, and taking it out removes both.

**Afterwards.** Project time that is done offers "Write it up", which starts a new entry linked to the project. A new entry dated today shows what was done today and what else was planned, with a button that puts it into the text; nothing is put there without it. What was not done is "also planned", never missed. A block stays on its own day: nothing is carried over, and a to-do or habit not done is simply ready to add again.

**Not in v1:** planning another day; reminders from a plan; the plan in the calendar, on the timeline, in a portfolio or in an evidence file; the plan in the AI's context.
