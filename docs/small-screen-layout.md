# Small-screen shell layout

## Text at 200% and the focus ring clear of the bars — 7 December 2026

Trial 37 on a Pixel 8 found three faults the earlier checks let through. Tab to
"Done (4)" on Plan stopped with its box ending exactly at the bottom bar, hiding
the bottom of its focus ring (the scroll margin equalled the bar's height; the
ring reaches 7px past the box): the margin is now the bar's height plus
`--ring-room` (8px), each at most 45% of the window, and `AppFrame` scrolls a text
box or date field whole into view after a keyboard Tab (the browser scrolls only
the caret). At font scale 2.0 the bottom bar broke labels inside words
("Captai/n's/Log"): on a phone the links are now flex items that are at least as
wide as their longest word, wrapping between words and to a second row when the five
do not fit one, with an ellipsis on the label as the last resort (the full text stays
the link's name). The "Now" flag overlapped the date: it is on one line and turns to
point left by its measured width. The new `a11y-text-200.spec.ts` checks all three
at 412 by 915 and 360 by 640, at normal text and 200%, in Chromium with the root
text size at 200%; a Pixel at font scale 2.0 has not been re-checked and is owed.
At 200% on a 360 wide phone the bottom bar is two rows, about 173px tall. See
[accessibility.md](accessibility.md).

## Keyboard focus clear of the fixed bars — 3 December 2026

On a phone the masthead and the bottom navigation stay in view while the page
scrolls under them. Tab to a control near the bottom of a long screen (Settings,
Storage at 360 × 640) left it behind the bottom navigation: WCAG 2.4.11 Focus
Not Obscured. `AppFrame` now measures the masthead and the navigation and
sets `--bar-top` and `--bar-bottom` on the document root; `theme.css` turns them
into a `scroll-margin` on the controls inside `main` (top always, bottom below
56rem; since 7 December the bar's height plus the ring's room, at most 45% of the window each), so the browser scrolls a focused
control clear of both. A scroll padding on the whole document was tried first
and dropped: it made the bars' own links count as out of view. The Undo toast that
sticks above the bottom bar uses `--bar-bottom` too (with the 3.5rem token as its
fallback), so it follows a bar made taller by a safe-area inset or enlarged text.
The keyboard run in
`a11y.spec.ts` covers Today, Journal, new entry, Plan, Calendar, Timeline,
Settings and Sync. See [accessibility.md](accessibility.md).

## Short guardian menu — 18 November 2026

The guardian menu could extend below a short viewport at 200% text. With a
40-character guardian name and a child profile, Settings was outside the
320 × 480 viewport and only 17% visible at 390 × 640. Both normal-text controls
passed. The first probe had used a desktop Settings link during mobile fixture
setup. Creating the child at desktop width and resizing before opening the menu
isolated the layout failure.

The menu now stays within the available viewport height and scrolls to options
below the fold. Four permanent Chromium cases cover both sizes at 100% and
200% text. All 16 layout cases passed and all ten captures were reviewed.
The earlier source completed all 587 unit files with 12,069 passes and nine
known skips. The height correction passed seven static stages and 17 focused
unit tests, 322 Chromium flows and two performance cases. Median opening time
for 5,000 facts was 1,869 ms against the 10,000 ms limit. Restore took 14,564 ms.
Normal build checks and all twelve package controls passed. The signed APK13
uses the existing trial certificate and passed verification against all 482
packaged app assets. Physical acceptance remains open and phones remain off
limits.

## Current candidate — 17 November 2026

The candidate changes CSS in AppFrame, PersonChip and TodayScreen. It preserves
APK12 and its source in the preceding worktree. Phones remain off limits.

Below the existing 56rem desktop breakpoint, the signed-in frame uses one
`minmax(0, 1fr)` column so intrinsic child widths cannot widen the page. The
header wraps its controls. The person-chip wrapper can shrink; the chip is
bounded by both 14rem and its available width. Its visible name still truncates,
while the accessible label contains the complete name.

The open person menu wraps complete names, including unbroken names. Its width
cap comes from the header: viewport width minus two 1rem margins and, on desktop,
the existing sidebar width. PersonChip applies that cap to its minimum and
maximum widths, with a viewport-based fallback for other hosts.

Today's existing 3:2 columns activate when its own inline-size container reaches
42rem. Enlarged text therefore cannot collapse the first column beside the
sidebar. The desktop navigation breakpoint remains unchanged.

The five primary navigation links retain their labels, destinations, active
state and minimum height. Items share available width and can shrink. Bottom
links have no horizontal padding and can wrap enlarged labels; desktop links
retain their existing 1rem padding. These changes do not clip page overflow,
reduce text, change the viewport meta tag or alter native system insets.

## Regression evidence

`test/e2e/small-screen-layout.spec.ts` contains 12 permanent Chromium cases:

- Six navigation, photo and calendar cases use 320px and 390px touch viewports,
  normal and 125% root text, a decoded saved photo at 480px height, the calendar
  audience dialog and all four calendar views.
- Six maximum-name cases use 320px, 900px and 1100px widths at 100% and 200% text.
  They check page and menu bounds, complete menu-name readability, actual Today
  heading text ranges and separation, Settings and return navigation.

The fixture checks the actual computed enlarged font and waits two animation
frames before capture. It sets a root style property allowed by the existing
CSP; no inline stylesheet or policy relaxation is used.

All 12 final cases, seven static stages and six reviewed full-page captures
pass. Normal web, desktop and Android asset gates and all 12 separate package
build controls also pass on the final frozen runtime inputs. Full unit and
318-flow/two-performance-case validation are being refreshed on that same
source before signed APK13 preparation. No incomplete resource-stopped batch
receives credit.

The initial regression reproduced a roughly 354px page width on a 320px
viewport, a 322px writing screen and intercepted navigation taps. Later enlarged
text exposed desktop Today-column overflow and a menu cap that ignored the
sidebar. The exact strengthened final regression against preserved before-fix
web assets records four controls passing and two desktop failures. Failed
reports and the earlier inline-stylesheet fixture error remain preserved.

An early screenshot showed stale paint even though the measured text ranges
were correct before, during and after menu use. Controlled captures after two
render frames were correct. That observation led to fixture synchronization,
without a further product change or an arbitrary sleep.

Earlier checks on the preceding CSS passed 12,069 unit tests with nine exact
known skips across 587 files, 312 Chromium flows and two performance cases.
Opening a generated 5,000-fact profile took 1,541/1,672/1,634 ms (median 1,634 ms,
unchanged 10,000 ms ceiling); restore took 9,298 ms. These are historical local
results, separate from the final-source refresh.

Three standalone test corrections are retained with their failed reports: the
notices closure now reflects the current QR dependency; the AUTH-cancellation
fixture uses a distinct signed fact while the old callback drains; and wrap
decoding searches the same two-relay union it counts. Production sync and AUTH
logic did not change. All 587 unit-test source files remain byte-identical to
the preceding full unit run.

These browser and fake-signer results do not establish native Android geometry,
physical touch or camera behavior, keyboard resizing, hosted CI or owner
acceptance. Native checks wait for explicit phone availability.
