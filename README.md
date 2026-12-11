# System design lab

Learn system design by building a real system on your own computer.

You work through short missions in your browser. Each mission asks one question,
like "One server is full. Now what?", and you answer it by changing the design on
the board. Every block on the board is a real program running in Docker: real app
servers, a real database, a real load balancer, and real visitors sending real
requests. The numbers you see are measured as it runs. Nothing is a simulation.

## Start

You need Docker: [Docker Desktop](https://www.docker.com/products/docker-desktop/),
OrbStack, or Docker Engine with Compose on Linux. Nothing else.

```sh
git clone <this repo>
cd system-design-lab
./start
```

The lab opens at http://localhost:4400.

The first start takes a few minutes. The page shows each step as it happens: it
builds the parts, adds 100,000 links for visitors to click, and spends about a
minute measuring how many visitors one server can handle on your computer. Every
mission is sized from that measurement, so a fast laptop and a slow one both get
missions that work. After the first time, the lab starts in seconds.

When you're done:

```sh
./stop            # stops everything; your links and measurements stay for next time
./stop --forget   # also deletes the database, so the next start begins fresh
```

If port 4400 is taken, run `LAB_PORT=4401 ./start`. On Windows, run these from a WSL
terminal (we haven't tried Windows yet).

## What you can learn today

| Problem | Missions | What runs on your computer |
| --- | --- | --- |
| Link shortener | 12 | Ruby app servers, nginx load balancer, Postgres and a standby copy of it, a watchdog that switches to the copy, three Postgres shards, a Redis cache, a Redis click queue, a click counter, k6 visitors, a k6 spammer |

The first four missions are Level 1, "Make it work": what happens on a click, how
far one server goes, adding servers behind a load balancer, and crashing a server on
purpose. Level 2, "Make it fast", starts with mission 5: a cache that answers
popular links from memory, so the database is asked far less often. In mission 6
you switch that cache off and find out what your visitors get. In mission 7 you
count every click in the background, with a queue and a click counter, and switch
the counter off to watch the clicks wait. In mission 8 a spammer floods you with
fake links, and you stop it with a limit on how fast one person can create links.
Level 3, "Make it survive", starts with mission 9: you crash the database, give it a
copy that follows every change, and crash it again to see what the copy saves.
In mission 10 a watchdog puts the copy in charge by itself when the database dies,
and you time how long nobody could save a link.
In mission 11 you split the links over three smaller databases (shards), and switch
one off to see how much breaks.
Mission 12 is the big day. The visitors triple, and you add servers until the design
could lose one. Then you crash a server and the database in the middle of the rush.
**Free build** lets you try any design with every part from the course.

## How it works

```
your browser ──► conductor ──► Docker ──► the parts on the board
  (the page)    (lab/conductor)           (app servers, database, ...)
```

- **The page** ([lab/web](lab/web)) draws the board, the missions and the numbers.
  It sends the design you want to the conductor and asks it for numbers once a
  second.
- **The conductor** ([lab/conductor](lab/conductor)) is a small Python program in
  its own container. It turns the board into `docker compose` commands, and reads
  its numbers from three places: a front door that every visitor passes through
  (what visitors see), Docker (how busy each part is), and Postgres (the database's
  work). The "Under the hood" section at the bottom of the page shows every command
  it runs.
- **Fair servers.** Each app server gets a fixed share of your computer's CPU (half
  a core on a 4-core machine), the way a small cloud server does. That is why two
  servers really have twice the room, as they would in a data center.

[lab/README.md](lab/README.md) has the details, and how to add a problem.

## Layout

```
start, stop            one command to start the lab, one to stop it
compose.yaml           the conductor, the only thing ./start runs directly
lab/
  conductor/           turns the board into containers, and measures them
  web/                 the page: board, missions, numbers
  runtime/             what the lab writes as it runs (git-ignored)
blocks/
  front-door/          where every visitor arrives, and where the lab measures them
  load-balancer/       nginx, sharing visitors between app servers
  visitors/            k6, sending clicks and new links at the rate you pick
problems/
  url-shortener/       the link shortener: app, database, missions, and the deeper lab
docs/specs/            the design for the missions still being built
```

## The deeper lab

Before the course became the front end, this repo was a lab you drove with shell
scripts. That lab is still here, and it goes much further: Redis, click counting,
rate limits, a standby database with failover, shards, an edge cache, Grafana, and a
written 35-minute interview walkthrough with every number measured.
See [problems/url-shortener](problems/url-shortener/README.md). It runs on its own
with `docker compose` from that folder, and also needs k6 and Python 3. The git tag
`v1` marks the repo as it was before this rewrite.

Missions 5 to 12 brought most of those parts into the course. The edge cache, Grafana
and the walkthrough are only in the deeper lab.
How the missions were planned is in [docs/specs](docs/specs/2026-12-10-missions-5-12-design.md).
