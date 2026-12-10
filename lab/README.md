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
it also means a rolling restart.

You can also switch a block off without taking it off the board. The conductor
stops its container, and the app servers still expect it to be there. That is how
mission 6 shows what a cache outage does, and how mission 7 shows clicks waiting in
the queue while the click counter is off.

A block can need another one. The click counter reads from the click queue, so its
container only runs while the queue is on the board too.

The conductor writes the board down in `runtime/board.json`: the design, the servers
you crashed and the blocks you switched off. If only the conductor restarts (after an
update, for example) while the lab's containers keep running, it reads the board back
and carries on. After `./stop`, or after your computer restarts, nothing is running,
so the lab starts small with no visitors.

The page never pretends. If a container is still starting, the board says so. If one
crashed, it shows as crashed until you start it again.

## Where the numbers come from

| Number on the page | Where it's measured |
| --- | --- |
| Visitors answered, errors, slowest replies (p99) | The front door's log. Every visitor passes through `lab-door` (nginx), which writes the status and time of each request to `runtime/door.log`. |
| How busy each server is | Docker's CPU stats for each container, as a share of what the server is allowed. |
| Database lookups and saves | Postgres's own transaction counter. |
| Answered from memory | Redis's own counters: lookups it answered (hits) and lookups it could not (misses). |
| Clicks waiting to be counted | The click queue's own length. The queue is a Redis stream, and the counter removes a note once it is counted. |
| Clicks counted | The sum of every link's clicks in Postgres, asked once a second while the queue runs. |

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

## How a problem plugs in

A problem lives in `problems/<name>/` and gives the lab three files:

- **`lab.compose.yaml`**: every container the problem could ever need, with fixed
  names (`lab-app-1` ... `lab-app-6`, `lab-db`, `lab-lb`, `lab-door`,
  `lab-visitors`, `lab-cache`, `lab-queue`, `lab-worker`). The conductor only starts and stops them. It never
  writes a compose file.
- **`lab.blocks.py`**: the problem's own blocks. For each one: its container, the
  app setting it switches on, and how it is measured. It also lists the board's
  choices that are app settings, and which blocks you can switch off and on. The
  conductor loads this file when it starts.
- **`course.js`**: the missions. Each one has a question, an intro, tasks that check
  the live numbers, what you learned, and a "What you measured" line. Numbers come
  from `K` (what the lab measured on your computer), so write `rate.scale(K)`, not
  `1,000`.

Shared parts live in `blocks/`: the front door, the load balancer and the visitors.

Today the conductor knows one problem, the link shortener. A second problem will
mean choosing the problem by name instead of by a constant.

## The conductor's API

All on `localhost` only. The port is published on 127.0.0.1, and requests with any
other `Host` header are refused.

| Request | What it does |
| --- | --- |
| `GET /api/state` | Setup steps, containers, each block's numbers, and the log of what the lab did |
| `POST /api/design` | The design you want: blocks, servers, visitors a second, on or paused, and `cfg` (the choices that are app settings, such as `fallback`) |
| `POST /api/action` | Something you do to a block: `app` `kill` (crash a server) or `app` `start`; `stop` (switch it off) or `start` for `cache` and `worker` |
| `POST /api/retry` | Try the setup again after it failed |

POST requests need the header `X-Lab: 1` and a JSON body, so another web page can't
send them from your browser. The conductor only runs a fixed list of commands, and
checks every design against the blocks it knows.

The conductor can control Docker, because it mounts the Docker socket. That is how
it starts containers for you. Like anything with the Docker socket, treat it as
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
- `./stop` and then `./start` puts everything back the way it was. `./stop --forget`
  also deletes the database.
