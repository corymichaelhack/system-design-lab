# The lab

Two pieces: a page you use, and a conductor that does what the page asks with real
containers. `./start` runs the conductor; the conductor serves the page and starts
everything else.

```
lab/
  conductor/conductor.py   the conductor (Python, standard library only)
  conductor/Dockerfile     Python plus the docker CLI and compose plugin
  web/                     the page: index.html, lab.css, js/
  runtime/                 files the lab writes while it runs (git-ignored)
```

## What happens when you press a button

1. You change the board: add the load balancer, set three app servers, move the
   visitors slider.
2. The page sends the design to the conductor (`POST /api/design`).
3. The conductor works out which containers should be running and runs the
   `docker compose` commands to get there. One server becomes `lab-app-1`, three
   become `lab-app-1` to `lab-app-3`. Moving the slider restarts the visitors at the
   new rate.
4. Once a second the page asks for the state (`GET /api/state`) and draws it: which
   containers run, what visitors saw, how busy each part is.

Some blocks change how the app servers work. The cache is one: the app has to be
told to use it. When you add such a block, the conductor starts the block's
container, then restarts the app servers one at a time with the new setting. This
is called a **rolling restart**. Behind a load balancer, the other servers carry the
visitors while one restarts, so nobody sees an error.

Some choices on a block work the same way. "If the cache stops answering" on the
App servers is one: it is a setting of the real app (`CACHE_FALLBACK`), so changing
it also means a rolling restart. "Limit how fast one person can create links" is
another (`RATE_LIMIT_ENABLED`). The limit keeps one small count for each person in
the cache's Redis, so it only works while the cache is on the board and running.

One choice is a program of its own: the spammer on the Visitors block. It is a second
k6, in the container `lab-spammer`, and it pauses when the visitors pause.

You can also switch a block off without taking it off the board. The conductor
stops its container, and the app servers still expect it to be there. That is how
mission 6 shows what a cache outage does, and how mission 7 shows clicks waiting in
the queue while the click counter is off.

A block can need another one. The click counter reads from the click queue, so its
container only runs while the queue is on the board too.

The **Database copy** is a second Postgres, in the container `lab-db-copy`. It is a
**standby**: it starts by copying everything the database has, and then it follows
every change the database makes. That is called replication. With the copy on the
board, the app servers ask it first when they look a link up
(`READ_REPLICA_ENABLED`), so adding it also means a rolling restart. When the copy
leaves the board, the lab deletes its files, and the next copy starts from nothing. A
copy that was away for a while may have missed more changes than the database still
keeps for it, and it could never catch up.

You can crash the database and start it again. A crash is `docker kill lab-db`: the
program dies with no warning, and its files stay on your disk. It stays down until
you start it, or until a fresh start. A conductor that restarts leaves it down too. A copy added while the database is down waits
for it: there is nothing to copy from.

The **Watchdog** is a small script in the container `lab-watchdog`
(`blocks/watchdog/watchdog.sh`). Every second it asks the database in charge one
question. After three in a row with no answer, it does a **failover**:

1. It checks that the copy answers and follows.
2. It writes the **leader record**, `runtime/db/primary`: the copy is in charge now.
   Both databases read this record when they start, so the old one can't start as
   the one in charge again.
3. It kills the old database (`docker kill`), in case it was only slow. This is the
   **fence**: it stops two databases from taking writes at once (split brain).
4. It promotes the copy (`pg_promote`), which then takes writes. If this step
   fails, the watchdog tries it again at its next check.

If the record can't be written, or the old database can't be killed, the watchdog
switches nothing: a wrong switch is worse than a late one.

The app servers know both databases and connect to the one that takes writes, so
they need no restart. When you start the old database again, it reads the record,
undoes what only it had (`pg_rewind`), and follows the copy. The two have swapped
places.

The watchdog only runs while the Database copy is on the board. To kill a database it
needs the Docker socket, like the conductor. It runs one script and takes no requests.

A **fresh start** puts the database back in charge: the copy stops, the record is
removed, the database is promoted if it was following, and the copy starts over from
nothing. If the old database was still down, it has only what it had when it crashed.
What the copy saved after that is dropped. Those are visitors' test links, which a
fresh start clears out anyway, and the clicks counted in that time. The same happens
when you take the copy off the board while it is in charge, and after `./stop`.

The **shards** are three small Postgres databases, in the containers `lab-shard-0`
to `lab-shard-2`. They are not a block of their own: they are the Database block's
choice "3 smaller ones (shards)". When you choose it, the lab does four things:

1. It starts the three shards, empty.
2. It copies every link, and every link's click count, from the database to the
   shard the link belongs on (`scripts/shard_backfill.rb`). The app works that out
   from the link's code, with a hash ring (`apps/ruby/lib/shard_router.rb`).
3. It restarts the app servers one at a time with `DB_SHARDS=3`. New codes are
   random from then on.
4. It restarts the click counter, which saves each count on the link's own shard.

The lab leaves a mark in each shard before the copy starts, and a second one only
when the whole copy has finished. If the copy fails, or the conductor restarts in the
middle, the second mark is missing: the shards are emptied and the copy starts over.

A link made between step 2 and the moment its server restarts stays behind in the one
database, and so does a click counted in that time. A real move to shards also has to
catch those. The lab does not: its visitors only click the links that were there from
the start, and a few seconds of click counts do not change what you see.

The copy reads from the database (`lab-db`). If a watchdog had put the Database copy
in charge, the lab first puts the database back in charge, as on a fresh start. If
the database is still crashed then, the shards wait until you start it again.

The lab keeps no copy of each shard, to go easy on your computer. So the Database copy
and the Watchdog rest while the links are on shards: they stay on the board, and
nothing of them runs. The one database (`lab-db`) keeps running, and nothing asks it.

"Switch one shard off" stops `lab-shard-2` (`docker compose stop`). Links on it can't
be saved or looked up until you switch it back on, and the click counter waits.

When you go back to one database, the app servers and the click counter restart
again, and the lab deletes the shards and their files. Links and clicks saved on the
shards are dropped. A fresh start with shards on the board empties them and fills
them again, with the click counter stopped meanwhile.

The conductor writes the board down in `runtime/board.json`: the design, the servers
you crashed, the blocks you switched off and a shard you switched off. If only the conductor restarts (after an
update, for example) while the lab's containers keep running, it reads the board back
and carries on. After `./stop`, or after your computer restarts, nothing is running,
so the lab starts small with no visitors.

The page never pretends. If a container is still starting, the board says so. If one
crashed, it shows as crashed until you start it again.

## Who is asking

A limit for each person only works if your system can tell people apart. On the real
internet it uses the address a request comes from (the IP address). In the lab, every
visitor comes from one container with one address, so a real limit would turn the
honest visitors away too.

The front door stands in for the internet here. It gives each visitor request an
address of its own, as if it came from a different person, and tells your system in
the `X-Forwarded-For` header. The spammer comes in at a second entrance, port 81,
and keeps its one real address. The door's log says which entrance each request
used, so the spammer's requests are never counted as visitors.

## A closed network

The lab's containers share one Docker network, and it is closed (`internal: true` in
`lab.compose.yaml`). Nothing on it can reach the internet, and nothing outside can
reach it. Your browser talks to the conductor, which sits outside and drives Docker.

Closed also keeps a crash honest. When the database is gone, each app server asks
Docker where `db` is. On a closed network Docker says "nowhere" in under a
millisecond. On an open one it passes every such question on to your computer's own
name server. On the test computer that answered about 600 a second, the app servers
queued up behind it, and a crashed database looked far worse than it is: about 670
clicks a second were answered, where the closed network measures about 3,700.

## Keeping your disk safe

Visitors create new links all the time, and a spammer creates them by the thousand.
Two rules stop them from filling your disk:

- A fresh start (a mission's start, "Start over", or a design from the Free build
  list) deletes every link made since the lab's own 100,000.
- When a spammer has saved a million fake links (about 170 MB), the lab stops it and
  deletes them. The page says so, and you can start a spammer again.

## Where the numbers come from

| Number on the page | Where it's measured |
| --- | --- |
| Visitors answered, errors, slowest replies (p99) | The front door's log. Every visitor passes through `lab-door` (nginx), which writes the status and time of each request to `runtime/door.log`. |
| How busy each server is | Docker's CPU stats for each container, as a share of what the server is allowed. |
| Database lookups and saves | Postgres's own transaction counter. |
| Answered from memory | Redis's own counters: lookups it answered (hits) and lookups it could not (misses). |
| Clicks waiting to be counted | The click queue's own length. The queue is a Redis stream, and the counter removes a note once it is counted. |
| Clicks counted | The sum of every link's clicks in Postgres, asked once a second while the queue runs. |
| Fake links saved, fake links turned away | The front door's log, for requests that came in at the spammer's entrance. Saved is the answer 201, turned away is 429. |
| Clicks failing, new links failing | The front door's log again: clicks (GET) and new links (POST) that got an error. |
| The database copy: following, lookups | Asked of the copy's own Postgres. It lists its connection to the database as "streaming" while it follows, and it counts its own transactions. "Database lookups a second" is the database and the copy together. |
| Work on the busiest shard | Each shard's own transaction counter, asked once a second. The share is the busiest shard's count out of all three. With the links on shards, "Database lookups a second" is the three together, and "Clicks counted" is the sum over the three. |
| Which database is in charge | Each Postgres says itself whether it is a standby (`pg_is_in_recovery()`). The one that is not takes the writes. |
| Time with no database in charge | The watchdog's own clock: from the moment Docker saw the old database stop to the moment the copy took writes. It writes its times to `runtime/db/watchdog.json`. While it is still happening, the page counts the seconds. |

One number is less exact than its name. With the limit switched on, the app servers
ask the cache's Redis about the limit too, and Redis counts those questions with the
link lookups. At 1,500 fake links a second that added about three points to
"Answered from memory": it read 92% where the links alone were near 89%.

The visitors are [k6](https://k6.io), sending clicks on 100,000 real links, and one
new link for every hundred clicks. A few links are far more popular than the rest,
as on the real internet: about half of all clicks go to the 1,000 most popular
links. That is what makes a cache useful.

## Fair servers, and missions sized to your computer

Each app server gets a fixed share of the CPU: 17% of your cores, rounded down to a
quarter core, between a quarter and one core. On a 4-core machine that is half a
core. This makes servers behave like small cloud servers: adding one adds room,
instead of fighting the others for the same cores.

On the first start, the conductor measures one server: it raises the visitors step
by step until the slowest replies pass 100 ms. It saves the result, and the most
visitors your computer can send, in `runtime/machine.json`. Every mission's numbers
are worked out from these two, so the missions fit your computer. The conductor
measures again when the app image or your number of cores changes. To force it,
delete `runtime/machine.json` and run `./start` again.

Mission 12 sends the most visitors: three times a quiet morning, which is 1.8 times
what one server handles. With one server at 3,000 visitors a second, that is 5,400.
It is sized for one computer that plays everything at once. On a 12-core laptop the
full board carried about 6,000 visitors a second and no more, however many servers
it had, because the visitors (k6), the two doors, the databases and the servers all
share the same cores. The slider goes higher than that. Past your computer's limit,
replies get slow and visitors go unanswered. That is a true result too: it is your
computer that is full, not your design.

The front door and the load balancer have room for such a rush. When the system
behind them is slow, thousands of visitors wait at once, and each one holds two
connections in nginx. So each nginx may hold 32,768 connections per worker, keeps up
to 1,024 open to the next block, and its container has extra port numbers
(`sysctls` in the compose file). With less room, nginx ran out and turned visitors
away itself, and the page showed errors that came from the lab and not from the
design.

All of these numbers need a quiet computer. If another program is using most of
your memory or CPU, the servers look busy with few visitors, and a mission can stall
on a step that worked the day before. Close the other program, or wait for it, and
play the mission again.

## How a problem plugs in

A problem lives in `problems/<name>/` and gives the lab three files:

- **`lab.compose.yaml`**: every container the problem could ever need, with fixed
  names (`lab-app-1` ... `lab-app-6`, `lab-db`, `lab-lb`, `lab-door`,
  `lab-visitors`, `lab-spammer`, `lab-cache`, `lab-queue`, `lab-worker`,
  `lab-db-copy`, `lab-watchdog`, `lab-shard-0` to `lab-shard-2`). The
  conductor only starts and stops them. It never writes a compose file.
- **`lab.blocks.py`**: the problem's own blocks. For each one: its container, the
  app setting it switches on, and how it is measured. It also lists the board's
  choices that are app settings, the choices that are a program of their own (the
  spammer), the choices that are a group of containers (the shards), and which
  blocks you can switch off and on. The conductor loads this
  file when it starts.
- **`course.js`**: the missions. Each one has a question, an intro, tasks that check
  the live numbers, what you learned, and a "What you measured" line. Numbers come
  from `K` (what the lab measured on your computer), so write `rate.scale(K)`, not
  `1,000`.

Shared parts live in `blocks/`: the front door, the load balancer, the visitors and
the spammer.

Today the conductor knows one problem, the link shortener. A second problem will
mean choosing the problem by name instead of by a constant.

## The conductor's API

All on `localhost` only. The port is published on 127.0.0.1, and requests with any
other `Host` header are refused.

| Request | What it does |
| --- | --- |
| `GET /api/state` | Setup steps, containers, each block's numbers, and the log of what the lab did |
| `POST /api/design` | The design you want: blocks, servers, visitors a second, on or paused, and `cfg` (the choices that are app settings, such as `fallback` and `limiter`; `flood`: how many fake links a second a spammer creates, or 0; and `shards`: 1 for one database, 3 for three shards) |
| `POST /api/action` | Something you do to a block: `kill` (crash it) or `start` for `app` and `db`; `stop` (switch it off) or `start` for `cache` and `worker`, and for `shards`, where it is one shard of the three |
| `POST /api/retry` | Try the setup again after it failed |

POST requests need the header `X-Lab: 1` and a JSON body, so another web page can't
send them from your browser. The conductor only runs a fixed list of commands, and
checks every design against the blocks it knows.

The conductor can control Docker, because it mounts the Docker socket. That is how
it starts containers for you. The watchdog mounts it too, to kill a database that
stopped answering. Like anything with the Docker socket, treat it as
having full control of your computer's Docker, and only run it from a copy of this
repo you trust.

## When something goes wrong

- The page shows each setup step, and the reason if one fails, with a button to try
  again.
- **Under the hood**, at the bottom of the page, lists every container and every
  command the lab ran.
- If a block will not start, the lab says why under the hood and tries again every
  few seconds. The app servers are not told about a block until it runs.
- After you update the lab, `./start` replaces any container that kept running from
  the old version.
- `docker logs lab-conductor` shows the conductor's own log.
- Servers "maxed out" with few visitors, or replies that take seconds? Another
  program is probably using your computer. The lab can only use what is left.
- `./stop` and then `./start` puts everything back the way it was. `./stop --forget`
  also deletes the database.
