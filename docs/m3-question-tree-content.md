# Question guide content — en-GB, 2026-10-18

This snapshot records the complete shipped tree wording and routing data for reconstruction. Keep it in sync with `core/tree/tree.json`, `messages/en-GB/tree-signals.json` and the catalogue. Exact displayed questions are stored in entries; changing future wording never rewrites old turns. `{subject}` is the name of the child a guardian is writing for; otherwise the engine leaves it empty and the screen fills it with the catalogue's `guidance.you` ("you"), so `core/tree` carries no user-facing word.

Openings use a 32-bit unsigned hash of the local YYYY-MM-DD string: start at zero; for each character use `(Math.imul(seed,31)+charCode) >>> 0`; select `seed % openings.length`. Existing entries today choose the connection set. Signals normalize NFKC, lowercase and curly apostrophes; match Unicode letter/number tokens, explicit whole phrases or declared prefixes. Priority: difficulty > making > curiosity > social > fallback.

## b7

Stages: opening, branch, todos, final. Openings: openingOne, openingTwo, openingThree. Connections: connectionOne, connectionTwo.

Calendar limit: 0; to-do limit: 1; final: final; optional final follow-up: none.

| Branch | Signal | Questions | Wrap |
|---|---|---|---|
| difficulty | difficulty | difficultyOne | — |
| making | making | makingOne | — |
| curiosity | curiosity | curiosityOne | — |
| social | social | socialOne | — |
| fallback | fallback | fallbackOne | — |

| Node | Kind / parameters / choices / gate | Captain | Journal | Work log |
|---|---|---|---|---|
| openingOne | text; params: subject; choices: making, playing, outside, friends, happy, sad, cross | Captain, what did {subject} do today? | What did {subject} do today? | What did {subject} do today? Pick one thing. |
| openingTwo | text; params: subject; choices: making, playing, outside, friends, happy, sad, cross | Captain, what would {subject} like to tell me about today? | What would {subject} like to tell me about today? | What would {subject} like to share? |
| openingThree | text; params: subject; choices: making, playing, outside, friends, happy, sad, cross | Captain, what did {subject} notice today? | What did {subject} notice today? | What did {subject} see or try today? |
| connectionOne | text; params: subject; choices: making, playing, outside, friends, happy, sad, cross | Captain, what else did {subject} do today? | What else did {subject} do today? | What else did {subject} try? |
| connectionTwo | text; params: subject; choices: making, playing, outside, friends, happy, sad, cross | Captain, what happened next for {subject} today? | What happened next for {subject} today? | What did {subject} do next? |
| difficultyOne | text; params: subject; choices: none | Captain, what was tricky for {subject}? | What was tricky for {subject}? | What did {subject} find hard? |
| makingOne | text; params: subject; choices: none | Captain, what did {subject} make? | What did {subject} make? | What did {subject} make or change? |
| curiosityOne | text; params: subject; choices: none | Captain, what did {subject} find interesting? | What did {subject} find interesting? | What did {subject} find out? |
| socialOne | text; params: subject; choices: none | Captain, how did {subject} feel about that? | How did {subject} feel about that? | How did {subject} feel then? |
| fallbackOne | text; params: subject; choices: none | Captain, what is one thing {subject} did today? | What is one thing {subject} did today? | What did {subject} do first? |
| todo | todo; params: subject, todo; choices: yes, notYet | Captain, did {subject} get to {todo}? | Did {subject} get to {todo}? | Did {subject} finish {todo}? |
| final | text; params: subject; choices: none | Captain, is there anything else for {subject} to remember? | Is there anything else for {subject} to remember? | What else would {subject} like to keep from today? |

| Signal | Whole words/phrases | Prefixes |
|---|---|---|
| difficulty | hard, stuck, confused, confusing, couldn't, failed, difficult, tricky, blocked | confus, fail |
| making | built, made, drew, wrote, coded, cooked, fixed, making, created, shipped, delivered, code, coding | build, draw, cook, fix, creat |
| curiosity | found out, learned, learnt, surprised, wondered, didn't know, discovered | learn, wonder, discover |
| social | fun, boring, with, friends, friend, alone, excited, sad, happy, cross, playing | excit |

## b11

Stages: opening, branch, calendar, todos, projects, wrap, final. Openings: openingOne, openingTwo, openingThree. Connections: connectionOne, connectionTwo.

Calendar limit: 2; to-do limit: 3; final: final; optional final follow-up: finalFollowup.

| Branch | Signal | Questions | Wrap |
|---|---|---|---|
| difficulty | difficulty | difficultyOne, difficultyTwo | difficultyWrap |
| making | making | makingOne, makingTwo | makingWrap |
| curiosity | curiosity | curiosityOne, curiosityTwo | curiosityWrap |
| social | social | socialOne, socialTwo | socialWrap |
| fallback | fallback | fallbackOne, fallbackTwo | fallbackWrap |

| Node | Kind / parameters / choices / gate | Captain | Journal | Work log |
|---|---|---|---|---|
| openingOne | text; params: none; choices: none | Captain, what did you get up to today? | What did you get up to today? | What happened today? |
| openingTwo | text; params: none; choices: none | Captain, what stands out from today? | What stands out from today? | What is worth recording from today? |
| openingThree | text; params: none; choices: none | Captain, where would you like to start with today? | Where would you like to start with today? | Which part of today should we start with? |
| connectionOne | text; params: none; choices: none | Captain, is there anything to add to today? | Is there anything to add to today? | What else happened today? |
| connectionTwo | text; params: none; choices: none | Captain, what has happened since you last wrote today? | What has happened since you last wrote today? | What has changed since your earlier note today? |
| difficultyOne | text; params: none; choices: none | Captain, what was the tricky part? | What was the tricky part? | What got in the way? |
| difficultyTwo | text; params: none; choices: none | Captain, did you get past it? | Did you get past it? | How did you respond to the obstacle? |
| makingOne | text; params: none; choices: none | Captain, what were you making? | What were you making? | What did you make or change? |
| makingTwo | text; params: none; choices: none | Captain, how did it turn out? | How did it turn out? | What was the outcome? |
| curiosityOne | text; params: none; choices: none | Captain, what caught your interest? | What caught your interest? | What did you learn? |
| curiosityTwo | text; params: none; choices: yes, notYet | Captain, would you like to find out more? | Would you like to find out more? | Do you want to explore this further? |
| socialOne | text; params: none; choices: none | Captain, how did that feel? | How did that feel? | How did this affect your day? |
| socialTwo | text; params: none; choices: none | Captain, who were you with, if anyone? | Who were you with, if anyone? | Who was involved, if anyone? |
| fallbackOne | text; params: none; choices: none | Captain, what is one thing that happened, even something small? | What is one thing that happened, even something small? | Choose one moment from today. |
| fallbackTwo | text; params: none; choices: none | Captain, did you make, try or find out anything? | Did you make, try or find out anything? | What did you make, try or learn? |
| calendar | text; params: event; choices: none | Captain, how did {event} go? | How did {event} go? | What happened at {event}? |
| todo | todo; params: todo; choices: yes, notYet | Captain, did you get to {todo}? | Did you get to {todo}? | Did you complete {todo}? |
| projects | projects; params: none; choices: newProject | Captain, did you work on any of these projects? | Did you work on any of these projects? | Which projects did you work on today? |
| difficultyWrap | text; params: none; choices: none | Captain, was there anything that went well? | Was there anything that went well? | What worked today? |
| makingWrap | text; params: none; choices: none | Captain, what would you like to keep in mind from making this? | What would you like to keep in mind from making this? | What will you carry into your next piece of work? |
| curiosityWrap | text; params: none; choices: none | Captain, what would you like to remember about what you found out? | What would you like to remember about what you found out? | What learning will you take forward? |
| socialWrap | text; params: none; choices: none | Captain, was there another moment you would like to remember? | Was there another moment you would like to remember? | What else mattered in your day? |
| fallbackWrap | text; params: none; choices: none | Captain, what would you like to remember from today? | What would you like to remember from today? | What should you carry forward from today? |
| final | text; params: none; choices: none | Captain, anything else from today you want to remember? | Anything else from today you want to remember? | Is there anything else to capture from today? |
| finalFollowup | text; params: none; choices: none | Captain, what would you like to add about that? | What would you like to add about that? | What else matters about that? |

| Signal | Whole words/phrases | Prefixes |
|---|---|---|
| difficulty | hard, stuck, confused, confusing, couldn't, failed, difficult, tricky, blocked | confus, fail |
| making | built, made, drew, wrote, coded, cooked, fixed, making, created, shipped, delivered, code, coding | build, draw, cook, fix, creat |
| curiosity | found out, learned, learnt, surprised, wondered, didn't know, discovered | learn, wonder, discover |
| social | fun, boring, with, friends, friend, alone, excited, sad, happy, cross, playing | excit |

## b15

Stages: opening, branch, calendar, todos, projects, wrap, final. Openings: openingOne, openingTwo, openingThree. Connections: connectionOne, connectionTwo.

Calendar limit: 2; to-do limit: 3; final: final; optional final follow-up: finalFollowup.

| Branch | Signal | Questions | Wrap |
|---|---|---|---|
| difficulty | difficulty | difficultyOne, difficultyTwo, difficultyThree | difficultyWrap |
| making | making | makingOne, makingTwo, makingThree | makingWrap |
| curiosity | curiosity | curiosityOne, curiosityTwo, curiosityThree | curiosityWrap |
| social | social | socialOne, socialTwo, socialThree | socialWrap |
| fallback | fallback | fallbackOne, fallbackTwo, fallbackThree | fallbackWrap |

| Node | Kind / parameters / choices / gate | Captain | Journal | Work log |
|---|---|---|---|---|
| openingOne | text; params: none; choices: none | Captain, what did you get up to today? | What did you get up to today? | What happened today? |
| openingTwo | text; params: none; choices: none | Captain, what stands out from today? | What stands out from today? | What is worth recording from today? |
| openingThree | text; params: none; choices: none | Captain, where would you like to start with today? | Where would you like to start with today? | Which part of today should we start with? |
| connectionOne | text; params: none; choices: none | Captain, is there anything to add to today? | Is there anything to add to today? | What else happened today? |
| connectionTwo | text; params: none; choices: none | Captain, what has happened since you last wrote today? | What has happened since you last wrote today? | What has changed since your earlier note today? |
| difficultyOne | text; params: none; choices: none | Captain, what was the tricky part? | What was the tricky part? | What got in the way? |
| difficultyTwo | text; params: none; choices: none | Captain, did you get past it? | Did you get past it? | How did you respond to the obstacle? |
| difficultyThree | text; params: none; choices: none | Captain, what might help next time? | What might help next time? | What would help you move forward? |
| makingOne | text; params: none; choices: none | Captain, what were you making? | What were you making? | What did you make or change? |
| makingTwo | text; params: none; choices: none | Captain, how did it turn out? | How did it turn out? | What was the outcome? |
| makingThree | text; params: none; choices: none | Captain, is it finished, or will you carry on? | Is it finished, or will you carry on? | What is finished, and what is next? |
| curiosityOne | text; params: none; choices: none | Captain, what caught your interest? | What caught your interest? | What did you learn? |
| curiosityTwo | text; params: none; choices: yes, notYet | Captain, would you like to find out more? | Would you like to find out more? | Do you want to explore this further? |
| curiosityThree | text; params: none; choices: none; only after curiosityTwo choice yes | Captain, how could you find out more? | How could you find out more? | What could you try to learn more? |
| socialOne | text; params: none; choices: none | Captain, how did that feel? | How did that feel? | How did this affect your day? |
| socialTwo | text; params: none; choices: none | Captain, who were you with, if anyone? | Who were you with, if anyone? | Who was involved, if anyone? |
| socialThree | text; params: none; choices: none | Captain, what would you like to remember about that? | What would you like to remember about that? | What would you take from this experience? |
| fallbackOne | text; params: none; choices: none | Captain, what is one thing that happened, even something small? | What is one thing that happened, even something small? | Choose one moment from today. |
| fallbackTwo | text; params: none; choices: none | Captain, did you make, try or find out anything? | Did you make, try or find out anything? | What did you make, try or learn? |
| fallbackThree | text; params: none; choices: none | Captain, what would you like to try next? | What would you like to try next? | What could you build on next time? |
| calendar | text; params: event; choices: none | Captain, how did {event} go? | How did {event} go? | What happened at {event}? |
| todo | todo; params: todo; choices: yes, notYet | Captain, did you get to {todo}? | Did you get to {todo}? | Did you complete {todo}? |
| projects | projects; params: none; choices: newProject | Captain, did you work on any of these projects? | Did you work on any of these projects? | Which projects did you work on today? |
| difficultyWrap | text; params: none; choices: none | Captain, was there anything that went well? | Was there anything that went well? | What worked today? |
| makingWrap | text; params: none; choices: none | Captain, what would you like to keep in mind from making this? | What would you like to keep in mind from making this? | What will you carry into your next piece of work? |
| curiosityWrap | text; params: none; choices: none | Captain, what would you like to remember about what you found out? | What would you like to remember about what you found out? | What learning will you take forward? |
| socialWrap | text; params: none; choices: none | Captain, was there another moment you would like to remember? | Was there another moment you would like to remember? | What else mattered in your day? |
| fallbackWrap | text; params: none; choices: none | Captain, what would you like to remember from today? | What would you like to remember from today? | What should you carry forward from today? |
| final | text; params: none; choices: none | Captain, anything else from today you want to remember? | Anything else from today you want to remember? | Is there anything else to capture from today? |
| finalFollowup | text; params: none; choices: none | Captain, what would you like to add about that? | What would you like to add about that? | What else matters about that? |

| Signal | Whole words/phrases | Prefixes |
|---|---|---|
| difficulty | hard, stuck, confused, confusing, couldn't, failed, difficult, tricky, blocked | confus, fail |
| making | built, made, drew, wrote, coded, cooked, fixed, making, created, shipped, delivered, code, coding | build, draw, cook, fix, creat |
| curiosity | found out, learned, learnt, surprised, wondered, didn't know, discovered | learn, wonder, discover |
| social | fun, boring, with, friends, friend, alone, excited, sad, happy, cross, playing | excit |

## adult

Stages: opening, branch, calendar, todos, projects, wrap, final. Openings: openingOne, openingTwo, openingThree. Connections: connectionOne, connectionTwo.

Calendar limit: 2; to-do limit: 3; final: final; optional final follow-up: finalFollowup.

| Branch | Signal | Questions | Wrap |
|---|---|---|---|
| blocker | difficulty | blockerOne, blockerTwo, blockerThree | blockerWrap |
| shipped | making | shippedOne, shippedTwo, shippedThree | shippedWrap |
| learned | curiosity | learnedOne, learnedTwo, learnedThree | learnedWrap |
| people | social | peopleOne, peopleTwo, peopleThree | peopleWrap |
| fallback | fallback | fallbackOne, fallbackTwo, fallbackThree | fallbackWrap |

| Node | Kind / parameters / choices / gate | Captain | Journal | Work log |
|---|---|---|---|---|
| openingOne | text; params: none; choices: none | Captain, what did you get up to today? | What did you get up to today? | What happened today? |
| openingTwo | text; params: none; choices: none | Captain, what stands out from today? | What stands out from today? | What is worth recording from today? |
| openingThree | text; params: none; choices: none | Captain, where would you like to start with today? | Where would you like to start with today? | Which part of today should we start with? |
| connectionOne | text; params: none; choices: none | Captain, is there anything to add to today? | Is there anything to add to today? | What else happened today? |
| connectionTwo | text; params: none; choices: none | Captain, what has happened since you last wrote today? | What has happened since you last wrote today? | What has changed since your earlier note today? |
| blockerOne | text; params: none; choices: none | Captain, what blocked your progress? | What blocked your progress? | What was the blocker? |
| blockerTwo | text; params: none; choices: none | Captain, how did you approach it? | How did you approach it? | What action did you take? |
| blockerThree | text; params: none; choices: none | Captain, what would help you move forward? | What would help you move forward? | What needs to change next time? |
| shippedOne | text; params: none; choices: none | Captain, what did you make or deliver? | What did you make or deliver? | What did you ship or change? |
| shippedTwo | text; params: none; choices: none | Captain, how did the outcome compare with what you intended? | How did the outcome compare with what you intended? | What was the result? |
| shippedThree | text; params: none; choices: none | Captain, what would you carry forward from this? | What would you carry forward from this? | What is the next step? |
| learnedOne | text; params: none; choices: none | Captain, what caught your interest? | What caught your interest? | What did you learn? |
| learnedTwo | text; params: none; choices: yes, notYet | Captain, would you like to find out more? | Would you like to find out more? | Do you want to explore this further? |
| learnedThree | text; params: none; choices: none; only after learnedTwo choice yes | Captain, how could you find out more? | How could you find out more? | What could you try to learn more? |
| peopleOne | text; params: none; choices: none | Captain, what stood out about working with other people today? | What stood out about working with other people today? | What mattered in your interactions today? |
| peopleTwo | text; params: none; choices: none | Captain, what part did you play? | What part did you play? | What was your contribution? |
| peopleThree | text; params: none; choices: none | Captain, what would you keep or change next time? | What would you keep or change next time? | What would you do differently next time? |
| fallbackOne | text; params: none; choices: none | Captain, what is one thing that happened, even something small? | What is one thing that happened, even something small? | Choose one moment from today. |
| fallbackTwo | text; params: none; choices: none | Captain, did you make, try or find out anything? | Did you make, try or find out anything? | What did you make, try or learn? |
| fallbackThree | text; params: none; choices: none | Captain, what would you like to try next? | What would you like to try next? | What could you build on next time? |
| calendar | text; params: event; choices: none | Captain, how did {event} go? | How did {event} go? | What happened at {event}? |
| todo | todo; params: todo; choices: yes, notYet | Captain, did you get to {todo}? | Did you get to {todo}? | Did you complete {todo}? |
| projects | projects; params: none; choices: newProject | Captain, did you work on any of these projects? | Did you work on any of these projects? | Which projects did you work on today? |
| blockerWrap | text; params: none; choices: none | Captain, was there anything that went well? | Was there anything that went well? | What worked today? |
| shippedWrap | text; params: none; choices: none | Captain, what would you like to keep in mind from making this? | What would you like to keep in mind from making this? | What will you carry into your next piece of work? |
| learnedWrap | text; params: none; choices: none | Captain, what would you like to remember about what you found out? | What would you like to remember about what you found out? | What learning will you take forward? |
| peopleWrap | text; params: none; choices: none | Captain, was there another moment you would like to remember? | Was there another moment you would like to remember? | What else mattered in your day? |
| fallbackWrap | text; params: none; choices: none | Captain, what would you like to remember from today? | What would you like to remember from today? | What should you carry forward from today? |
| final | text; params: none; choices: none | Captain, anything else from today you want to remember? | Anything else from today you want to remember? | Is there anything else to capture from today? |
| finalFollowup | text; params: none; choices: none | Captain, what would you like to add about that? | What would you like to add about that? | What else matters about that? |

| Signal | Whole words/phrases | Prefixes |
|---|---|---|
| difficulty | hard, stuck, confused, confusing, couldn't, failed, difficult, tricky, blocked | confus, fail |
| making | built, made, drew, wrote, coded, cooked, fixed, making, created, shipped, delivered, code, coding | build, draw, cook, fix, creat |
| curiosity | found out, learned, learnt, surprised, wondered, didn't know, discovered | learn, wonder, discover |
| social | fun, boring, with, friends, friend, alone, excited, sad, happy, cross, playing | excit |

## Stable answer chips

| Id | Displayed words |
|---|---|
| yes | Yes |
| notYet | Not yet |
| no | No |
| newProject | Something new |
| making | Made something |
| playing | Played |
| outside | Went outside |
| friends | With friends |
| happy | Felt happy |
| sad | Felt sad |
| cross | Felt cross |
