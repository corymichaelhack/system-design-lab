# Testing design lab

A friendly way to learn system design by building one. You start with three blocks:
visitors, one app server and a database. Twelve short missions each ask one question
and add one idea, until you have a link shortener that survives a crashed server, a
dead cache and a dead database.

Open `index.html` in a browser. There is no server and no build step.

## How a mission works

1. Read the question. For example: "One server is full. Now what?"
2. Do the tasks in the yellow box. They tick themselves when you do them. The next
   thing to touch is marked in yellow on the page.
3. Read what you learned: the idea in plain words, the new terms, a sentence you
   could say in an interview, and what the real lab measured.

The board starts each mission with everything you built before. Blocks connect
themselves when you add them. Only the blocks, choices and faults you have met so far
are shown.

| Level | Missions |
| --- | --- |
| 1. Make it work | A click on a short link, one server's limit, more servers, a crashed server |
| 2. Make it fast | A cache, a dead cache, counting clicks, a flood of fake links |
| 3. Make it survive | A database copy, automatic failover, shards, the big day |

**Free build** unlocks every block, choice and fault at once. It has a checklist of
what a good design promises, three ready-made designs, things to try, and the command
that runs your design on the real lab.

Your progress is saved in the browser (localStorage).

## It is a model, not the lab

Nothing here sends a request. The page works out, with arithmetic, what would happen
to the visitors in your design. Its constants are the numbers measured in
[`url-shortener`](../url-shortener/), on one laptop. "Is any of this real?" at the
bottom of the page lists each constant and where it comes from.

So the page shows what to expect and what to look for. The Docker lab is the
measurement.

## Files

| File | What it holds |
| --- | --- |
| `index.html`, `lab.css` | The page and its styles (light and dark) |
| `js/blocks.js` | The blocks: names, plain-language descriptions, choices, and how they connect |
| `js/model.js` | The model: one step of traffic through a design, the faults, the constants |
| `js/url-shortener.js` | The course: gauges, missions, and the Free build content |
| `js/app.js` | The page: board, lesson, gauges, block panel, progress |

The files are plain scripts on one global, `window.Lab`. `app.js` knows nothing about
link shorteners.

## Adding a course

A course is a file like `js/url-shortener.js`. It sets `Lab.SCENARIO`:

- `name` and `levels`: the header and the level names
- `gauges`: the numbers a learner can watch. Each has a label, a value, a one-line
  explanation and a verdict in words ("fast", "too slow")
- `actions`: friendly names for the faults, and what to watch after each one
- `missions`: for each one a question, a short introduction, tasks with a test each,
  what it adds or unlocks, three gauges, the "what you learned" text, and a `start()`
  design
- `free`: the promises, ready-made designs and ideas for Free build

Keep the rules that make it friendly: one new idea per mission, a question as the
title, and no term before the mission that explains it.

The blocks carry over to most problems. A news feed, a chat or a typeahead needs a
few new blocks in `blocks.js` (a fan-out worker, a connection gateway, a prefix
index) and their arithmetic in `model.js`. Measure those in a lab first: the page is
only as good as its numbers.
