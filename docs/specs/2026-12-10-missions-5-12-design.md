# Missions 5 to 12: design

Approved by Cory on December 10, 2026. Branch: `missions-5-12`.

## Goal

Make the eight "coming soon" missions of the link shortener course playable on the
real lab. Each mission adds one idea, as real containers, with measured numbers.

Missions 1 to 4 run today. The old simulated course (commit `d08b6cd`, file
`design-lab/js/url-shortener.js`) has the text for all twelve. Reuse that text, and
replace its made-up numbers with numbers the lab measures.

## What stays the same

- The lab needs only Docker. No tool is installed on the learner's computer.
- Nothing is simulated. Every number comes from a running program.
- Missions are sized to the computer: rates come from `K.one` and `K.max`.
- The conductor runs a fixed list of commands and checks every design it is sent.
- No new images: `redis:8`, `postgres:17` and `docker:29-cli` are the only bases.

## How the conductor grows

Today the conductor knows four blocks, two actions and three measurements, each
written by hand. Eight more missions in that style would double the file.

- **One entry per block.** An entry says which containers the block needs, which
  app switches it sets, what you can do to it, and how it is measured.
- **The board decides the app's settings.** The conductor turns the design into
  environment variables for the app servers (cache on, clicks on, and so on).
- **Rolling restart.** When a setting changes, the conductor restarts the app
  servers one at a time. Behind a load balancer, visitors see no errors.
- **Problem parts live with the problem.** The link shortener's blocks move to
  `problems/url-shortener/`, so the conductor stays a general engine.

The design sent by the page (`POST /api/design`) gains a `cfg` object for the real
choices: `fallback`, `limiter`, `flood`, `shards`. The conductor checks each one.

## The missions

| # | Mission | New containers | What the learner does | New measurement |
| --- | --- | --- | --- | --- |
| 5 | Remember the answers | `lab-cache` (Redis) | Adds the cache, watches it fill | Share answered from memory: Redis's hit and miss counters |
| 6 | Lose the cache | none | Switches the cache off, sees errors, picks "Ask the database instead" | Errors at the front door |
| 7 | Count every click | `lab-queue` (Redis), `lab-worker` | Adds both, switches the counter off and on | Clicks waiting (the stream), clicks counted (Postgres) |
| 8 | Stop the spam | `lab-spammer` (k6) | Starts a spammer, switches on the limit | Fake links saved and turned away, at the front door |
| 9 | Keep a copy | `lab-db-copy` (Postgres standby) | Crashes the database and starts it again, adds the copy, then crashes and starts it once more | Clicks failing and new links failing, each a second |
| 10 | Switch by itself | `lab-watchdog` | Adds the watchdog, crashes the database, fixes nothing, then starts the old database and sees it come back as the copy | Time with no database in charge |
| 11 | Split the data | `lab-shard-0` to `lab-shard-2` | Picks 3 shards, switches one off and on | Work on the busiest shard, and new links failing a second |
| 12 | The big day | none | Triples the visitors from a quiet morning, adds servers until one could crash unnoticed, crashes a server, crashes the database | How busy the servers would be with one down |

## Changes that are more than wiring

- **Popular links (mission 5).** Visitors click a few popular links most of the
  time, as real traffic does. With 100,000 equally popular links, a slow computer
  needs minutes to fill the cache. Tune it so the cache answers most clicks within
  a minute on a slow computer.
- **A "no plan B" switch (mission 6).** The app always falls back to the database
  when the cache fails. The mission needs the unsafe behaviour first. Add
  `CACHE_FALLBACK` to the app: `true` (the default) keeps today's behaviour, `false`
  answers 503 when the cache can't be reached. Ruby tests cover both.
- **Visitors look like many people (mission 8).** Every k6 visitor comes from one
  address, so a real limit would refuse honest visitors too. The front door gives
  each visitor request its own address and leaves the spammer with one. The front
  door's log also says who sent each request, so spam is counted apart from
  visitors.
- **The database start script (missions 9 and 10).** `lab-db` switches to
  `db/node/start.sh`, which decides which database is in charge from a leader
  record. Existing links stay.
- **A closed network (mission 9).** The lab's Docker network is `internal`. When a
  container is gone, the others must learn it fast and the same way on every
  computer. On an open network Docker passes each failed name lookup on to the
  computer's own name server, and a crashed database then looks far worse than it
  is. Found while measuring mission 9.
- **The watchdog (mission 10).** A container with `psql` and the Docker
  command-line tool. It reuses the logic in `scripts/watcher.sh`: three missed
  checks, kill the old database (fencing), then promote the copy. It mounts the
  Docker socket, like the conductor. As built: it writes the leader record before
  the kill, not after, so a database started in between can't come up in charge.
  The app servers and the click counter get both database addresses and pick the
  one that takes writes.
- **Back to the start position (mission 10).** A fresh start, a board without the
  copy, and `./stop` all put `lab-db` back in charge. What only the copy had is
  dropped: test links and some click counts.
- **Shards (mission 11).** Three small Postgres databases, filled from the main
  one each time they start. They are a choice on the Database block, not a block.
  The copy and the watchdog rest while shards are in use. Going back to one
  database deletes the shards, with the links and clicks saved on them since.

## Checking each mission

`lab/check/play.mjs` is a developer tool that needs Node. It loads the real
`blocks.js`, `live.js` and `course.js`, plays a mission through the conductor's
API, and prints which tasks tick and the numbers at each tick. The lab itself
still needs only Docker.

Each slice is done when:

1. The play script ticks every task of the mission on this computer.
2. Missions 1 to 4 still tick.
3. The Ruby tests pass, when the app changed.
4. Cory has played the mission in the browser.

## Build order

One slice per mission, in order. Each mission starts from the board the last one
ended with, so the order can't change. One commit per slice, when Cory says so.

1. **Mission 5**, with the groundwork: block entries, app settings from the board,
   rolling restart, Redis measurements, popular links, the play script.
2. **Mission 6**: the cache "Switch it off" and "Switch it back on" actions, the
   `fallback` choice.
3. **Mission 7**: queue and click counter, their measurements, counter off and on.
4. **Mission 8**: the spammer, visitor addresses at the front door, the `limiter`
   choice.
5. **Mission 9**: the database copy, the new start script, crash and start for the
   database.
6. **Mission 10**: the watchdog container.
7. **Mission 11**: the shards.
8. **Mission 12**: the big day. Measure again what this computer can send with
   every block running.

   As built: measured by hand, not by the conductor. With every block running, a
   12-core laptop carried about 6,000 visitors a second, far under `K.max`
   (13,500). So the rush is 1.8 times `K.one` (5,400 here), and it is three times
   the mission's own quiet morning, not three times an ordinary day. The first
   measurement also found that nginx in the front door and the load balancer ran out
   of connections and port numbers when replies were slow. Both got more room.

After each slice: update the README table, `lab/README.md`, the free build blocks
(`Lab.REAL`), and remove the mission from the `soon` list.

## Risks

- **Mission 12 sizing.** `K.max` was measured with app servers, a load balancer and
  a database only. With eight more containers the real limit is lower. Slice 8 may
  add a second measurement. (It did not: see slice 8. `K.max` is still the old
  estimate, and it is only the top of the slider.)
- **Re-measure after an app change.** The lab measures one server again when the
  app image changes. The app changes once, in slice 2. Build it early.
- **Measuring costs CPU.** Each new measurement is a `docker exec` a second. Watch
  the conductor's own CPU, and read Redis directly if it grows.

## Out of scope

- The Edge block.
- The advanced choices: code styles, connection pool size, synchronous copies, the
  modulo shard router, adding a fourth shard.
- A second problem.
