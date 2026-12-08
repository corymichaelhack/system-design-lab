# Testing design lab

A bench for trying a design before you build it. You drag blocks onto a canvas
(a load balancer, app servers, Redis, Postgres, a standby, a click queue, a worker,
a watcher, an edge), wire them, send load through them and break them. Charts show
what the users see and what happens inside. It grew out of the URL shortener's
control panel.

Open `index.html` in a browser. There is no server and no build step.

## It is a model, not the lab

Nothing here sends a request. The page follows the load through whatever you wired,
with arithmetic. Its constants are the numbers measured in
[`url-shortener`](../url-shortener/), on one laptop. The table at the bottom of the
page lists each constant and the result it comes from.

So the bench shows what to expect and what to look for. The Docker lab is the
measurement. The page builds the `./scripts/experiment.sh` command for your bench
("Run it for real"), and each fault in the log shows its own command.

## What is on the page

- **Missions.** 14 of them, in the order of the lab's weekends. Each one has a
  question, steps, checks that tick by themselves, and then the lab's answer: what it
  measured, what to say in an interview, and the command to run it for real.
- **The bench.** Drag a block from the tray. Drag from the dot on a block's right
  edge to wire it. Drop a load balancer or an edge on a wire to put it in the path.
- **The inspector.** Select a block to change its design (instances, pool size,
  shards, cache size, and so on) or to break it. Each fault says what to watch.
- **The dashboard.** 6 tiles and 8 charts over the last 3 minutes. Dashed lines mark
  what you did.

The design is saved in the browser (localStorage).

## Files

| File | What it holds |
| --- | --- |
| `index.html`, `lab.css` | The page and its styles (light and dark) |
| `js/blocks.js` | The blocks, their settings, and which pairs can be wired |
| `js/model.js` | The model: one step of load through a design, the faults, the constants |
| `js/url-shortener.js` | The problem: brief, goals, missions, presets |
| `js/app.js` | The page: drag and drop, wires, inspector, missions, charts |

The files are plain scripts on one global, `window.Lab`. `app.js` knows nothing about
URL shorteners.

## Adding a problem

A problem is a scenario file like `js/url-shortener.js`. It sets `Lab.SCENARIO`:

- `name`, `brief`, `numbers`: the header
- `start()` and `presets`: designs to begin from
- `goals`: the requirements, each with a test that returns `ok`, `bad` or `idle`
- `missions`: a question, steps, checks, the measured answer, and a `setup()` design
- `facts`: one measured line per block, for the inspector
- `lint(x)`: open questions in the current design

The blocks carry over to most problems. A news feed, a chat or a typeahead needs a
few new blocks in `blocks.js` (a fan-out worker, a connection gateway, a prefix
index) and their arithmetic in `model.js`. Measure those in a lab first: the bench is
only as good as its numbers.
