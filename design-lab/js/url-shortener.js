// The link shortener, as a course: twelve small missions that grow one design.
// Each mission asks one question, adds one idea, and ends with what to take away.
// The numbers quoted from "the real lab" come from url-shortener/README.md and
// EXPERIMENTS.md.
//
// Another design problem is another file like this one (see ../README.md).
(function () {
  const Lab = (window.Lab = window.Lab || {});
  const mk = (nodes, cfg, extra) => Lab.design(Object.assign({ nodes, cfg }, extra));

  // --- The board at the start of each mission: the last one, plus what was learned. ---
  const SPREAD = { client: [170, 190], app: [470, 178], db: [770, 190] }; // three blocks in a row
  const FIRST = ['client', 'app', 'db'];
  const SCALED = ['client', 'lb', 'app', 'db'];
  const CACHED = SCALED.concat('cache');
  const COUNTED = CACHED.concat('queue', 'worker');
  const COPIED = COUNTED.concat('replica');
  const GUARDED = COPIED.concat('watcher');
  const app = (more) => Object.assign({ n: 4, redisTimeout: 50 }, more);
  const SAFE = { fallback: true }, FAIR = { fallback: true, limiter: true };
  const visitors = (reads) => ({ reads });

  const dead = (x) => x.D.appUp.slice(0, x.c.app.n).some((up) => !up);
  const shardsUp = (x) => x.D.shardUp.slice(0, x.c.db.shards).every(Boolean);
  const share = (part, all) => (all > 0 ? part / all : 0);

  const num = (v) => Math.round(v).toLocaleString('en-US');
  const ms = (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`);
  const pct = (v) => `${v > 99.5 && v < 100 ? v.toFixed(1) : Math.round(v)}%`;

  Lab.SCENARIO = {
    id: 'url-shortener',
    name: 'Build a link shortener',
    levels: ['Make it work', 'Make it fast', 'Make it survive'],

    // The numbers under the board. Each mission shows the three that matter to it.
    // verdict: how the number is doing, as a tone and a word.
    gauges: {
      speed: {
        label: 'Slowest replies', value: (x) => (x.M.on ? x.M.p99 : null), show: ms, goal: 100,
        help: 'How long the unluckiest 1 in 100 visitors waits for a reply. Engineers call it p99 latency. The goal here is under 100 ms, a tenth of a second.',
        verdict: (v, x) => (!x.M.on ? ['', 'paused'] : v == null ? ['bad', 'nobody gets a reply'] : v < 100 ? ['good', 'fast'] : ['bad', 'too slow']),
      },
      busy: {
        label: 'How busy each server is', value: (x) => x.M.cpu, show: pct, max: 100,
        help: 'How much of its time a server spends working. Near 100% it has no room left, and visitors start waiting in line.',
        verdict: (v) => (v < 75 ? ['good', 'room to spare'] : v < 97 ? ['warn', 'working hard'] : ['bad', 'maxed out']),
      },
      answered: {
        label: 'Visitors answered', value: (x) => (x.M.on ? 100 * share(x.M.readOk + x.M.writeOk, x.M.reads + x.M.writes) : null), show: pct, max: 100,
        help: 'Out of everyone who asked, how many got a proper reply in time.',
        verdict: (v, x) => (!x.M.on ? ['', 'paused'] : v >= 99.5 ? ['good', 'everyone'] : v >= 90 ? ['warn', 'some are left waiting'] : ['bad', 'many are left waiting']),
      },
      errors: {
        label: 'Errors a second', value: (x) => x.M.readErr + x.M.writeErr, show: num,
        help: 'Visitors who got an error page instead of what they asked for.',
        verdict: (v) => (v < 0.5 ? ['good', 'none'] : ['bad', 'visitors see error pages']),
      },
      memory: {
        label: 'Answered from memory', value: (x) => (x.M.hit == null ? null : x.M.hit * 100), show: pct, max: 100,
        help: 'The share of lookups the cache answered by itself, without asking the database. Engineers call it the cache hit rate.',
        verdict: (v, x) => (v == null ? ['', 'no cache in use'] : x.M.cacheState !== 'up' ? ['bad', 'the cache is off'] : v > 90 ? ['good', 'nearly everything'] : ['', 'the cache is filling up']),
      },
      dbwork: {
        label: 'Database lookups a second', value: (x) => x.M.tx.db + x.M.tx.replica + x.M.tx.shards.reduce((a, v) => a + v, 0), show: num,
        help: 'How many questions the database answers every second. The fewer, the more room it has left.',
        verdict: () => ['', ''],
      },
      waiting: {
        label: 'Clicks waiting to be counted', value: (x) => x.M.backlog, show: num,
        help: 'Notes sitting in the click queue. They are safe there until the click counter gets to them.',
        verdict: (v, x) => (!x.has('queue') ? ['', 'no queue yet'] : v < 3000 ? ['good', 'all caught up'] : ['warn', 'piling up']),
      },
      counted: {
        label: 'Clicks counted so far', value: (x) => x.D.tot.counted, show: num,
        help: 'Clicks the click counter has added to the database since this mission started.',
        verdict: (v, x) => (x.M.counting ? ['good', 'counting'] : ['', 'nobody is counting']),
      },
      junk: {
        label: 'Fake links saved', value: (x) => x.D.tot.junk, show: num,
        help: 'Junk the spammer managed to store in your database. It stays there until someone cleans it up.',
        verdict: (v) => (v < 1 ? ['good', 'none'] : ['bad', 'junk in the database']),
      },
      blocked: {
        label: 'Fake links turned away a second', value: (x) => x.M.refusedApp + x.M.refusedEdge, show: num,
        help: 'Requests refused at the door because one person sent too many.',
        verdict: (v, x) => (x.M.flood > 0 && v < 1 ? ['bad', 'nothing stops the spam'] : ['', '']),
      },
      clicksok: {
        label: 'Clicks that work', value: (x) => (x.M.on ? 100 * share(x.M.readOk, x.M.reads) : null), show: pct, max: 100,
        help: 'Out of everyone clicking a short link, how many land on the right page.',
        verdict: (v, x) => (!x.M.on ? ['', 'paused'] : v >= 99.5 ? ['good', 'all of them'] : ['bad', 'some clicks fail']),
      },
      newfail: {
        label: 'New links failing a second', value: (x) => x.M.writeErr, show: num,
        help: 'People who tried to create a link and got an error.',
        verdict: (v) => (v < 0.5 ? ['good', 'none'] : ['bad', 'people cannot create links']),
      },
    },
    freeGauges: ['speed', 'errors', 'busy', 'memory', 'dbwork', 'waiting'],

    // Friendly names for what you can do to a block, and what to look for after. Keyed by block:action.
    actions: {
      'app:kill': ['Crash one server', 'The load balancer sends visitors to the servers that are left. Watch how busy they get.'],
      'app:start': ['Start the crashed server', 'The load balancer finds it again within a few seconds.'],
      'app:scan': ['Guess nearby links', 'A stranger tries the 1,000 codes next to one they know. How many real links they find depends on how codes are made.'],
      'cache:stop': ['Switch it off', 'With a plan B, visitors notice nothing. Without one, every visitor gets an error.'],
      'cache:start': ['Switch it back on', 'It comes back empty, and fills up again as visitors arrive.'],
      'cache:slow': ['Make it slow', 'Every answer now takes 80 ms. A slow part can hurt more than a dead one.'],
      'cache:unslow': ['Make it fast again', 'Lookups go back to the cache.'],
      'cache:flush': ['Empty it', 'The database takes over while the cache fills up again.'],
      'cache:warm': ['Fill it up', 'Puts every link in the cache, so it starts full.'],
      'db:kill': ['Crash it', 'With a watchdog, the copy takes over in about 3 seconds. Without one, new links fail until you start it again.'],
      'db:restart': ['Restart it', 'About a second with no database in charge. A few new links fail, then everything reconnects.'],
      'db:switchover': ['Swap roles on purpose', 'A planned swap: the copy takes charge in under a second, and nothing is lost.'],
      'db:start': ['Start it again', 'If the copy took over while it was away, it comes back as the new copy.'],
      'db:stop': ['Switch the copy off', 'Lookups move to the main database. Nobody sees an error.'],
      'db:lag': ['Hold it 5 seconds behind', 'Visitors notice nothing. Now crash the main database and see what is missing.'],
      'db:unlag': ['Let it catch up', 'The copy is up to date again.'],
      'db:stop:': ['Switch off shard', 'New links that belong on this shard fail: about 1 in 3. Everything else carries on.'],
      'db:start:': ['Switch on shard', 'New links work again at once.'],
      'db:addshard': ['Add a fourth shard', null],
      'queue:stop': ['Crash the queue', 'Visitors are still sent on their way. Clicks made now are not counted.'],
      'queue:start': ['Start the queue', 'It still has everything that was waiting before the crash.'],
      'worker:stop': ['Switch it off', 'Visitors notice nothing. Their clicks pile up in the queue.'],
      'worker:start': ['Switch it back on', 'It works through everything that waited, very quickly.'],
      'watcher:stop': ['Switch it off', 'Nobody is watching the database now. If it dies, it stays dead until someone starts it.'],
      'watcher:start': ['Switch it back on', 'It checks the database every second again.'],
      'edge:stop': ['Switch it off', 'Every visitor fails. The edge is the only way in.'],
      'edge:start': ['Switch it back on', 'Visitors get through again at once.'],
      'lb:stop': ['Switch it off', 'Every visitor fails. One load balancer is itself a part with no spare.'],
      'lb:start': ['Switch it back on', 'Visitors get through again at once.'],
    },

    missions: [
      {
        id: 'hello', level: 0, short: 'Meet your system',
        title: 'What happens when someone clicks a short link?',
        intro: [
          `Welcome! You are going to build a link shortener like Bitly, one small piece at a time. It turns a long web address into a short one, and sends anyone who clicks the short one to the right page.`,
          `On the board is the smallest design that can work. <b>Visitors</b> send requests. An <b>app server</b> answers them. A <b>database</b> remembers every link.`,
          `You don't need to know any of this yet. Just try things. Nothing here can break for real.`,
        ],
        tasks: [
          { text: `Press <b>Send visitors</b> and watch the dots travel`, target: 'run', hint: `The button is just above the board.`, test: (x) => x.M.on },
          { text: `Click the <b>App server</b> on the board to see what it does`, target: 'app', test: (x) => x.ui.seen.app },
          { text: `Now click the <b>Database</b>`, target: 'db', test: (x) => x.ui.seen.db },
        ],
        gauges: ['answered', 'speed', 'busy'],
        done: {
          learned: [
            `Every dot is one request. A blue dot is a visitor clicking a link: the app looks up where it leads and sends them on. An orange dot is someone creating a new link, which the database saves.`,
            `For every new link there are about 100 clicks. A system like this is called <b>read-heavy</b>: it mostly looks things up. That one fact shapes every choice you are about to make.`,
          ],
          words: [['Request', 'One visitor asking your system for something.'], ['Server', 'A computer running your program, waiting for requests.'], ['Read-heavy', 'Looking things up far more often than saving new things.']],
          say: `A link shortener is read-heavy: about 100 redirects for every new link. So I'll design for fast reads first.`,
          lab: `The lab sends 100 reads for every write. It plans for 4,000 reads and 40 writes a second on a normal day.`,
        },
        start: () => mk(FIRST, { client: visitors(1000) }, { at: SPREAD, run: false }),
      },
      {
        id: 'limit', level: 0, short: 'Find the limit',
        title: 'How many visitors can one server handle?',
        intro: [
          `Right now 1,000 visitors arrive every second, and one server keeps up easily. But how far can it go? The only way to know is to push it.`,
          `Keep an eye on <b>Slowest replies</b> under the board. It shows how long the unluckiest visitors wait. You want it under 100 milliseconds, which is a tenth of a second.`,
        ],
        tasks: [
          { text: `Drag the <b>Visitors</b> slider up to 2,000 a second`, target: 'rate', hint: `The slider is above the board. You can also click it and use the arrow keys.`, test: (x) => x.M.reads >= 2000 },
          { text: `Keep going until <b>Slowest replies</b> goes over 100 ms`, target: 'rate', hint: `It happens somewhere past 3,000 visitors a second.`, hold: 2, test: (x) => x.M.usable === 1 && x.M.p99 > 100 },
        ],
        gauges: ['speed', 'busy', 'answered'],
        done: {
          learned: [
            `You found the limit. Up to about 3,000 visitors a second, replies come back in a few milliseconds. A little past that, the server is busy all the time, requests start waiting in line, and the wait grows very quickly.`,
            `Notice what was fine the whole time: the database. The part that runs out first is called the <b>bottleneck</b>. Here it is the app server, so that is the part to fix.`,
          ],
          words: [['Latency', 'How long a visitor waits for a reply.'], ['p99', 'The wait of the slowest 1 in 100 visitors. Averages hide the unlucky ones, so engineers watch this instead.'], ['Bottleneck', 'The one part that runs out first and holds everything else back.']],
          say: `Before adding anything, I'd load test one server to find where it tops out and which part is the bottleneck.`,
          lab: `One Ruby server took about 3,300 reads a second before its replies got slow.`,
        },
        start: () => mk(FIRST, { client: visitors(1000) }, { at: SPREAD }),
      },
      {
        id: 'scale', level: 0, short: 'Add more servers',
        title: 'One server is full. Now what?',
        intro: [
          `Good news: people love your link shortener. 4,000 visitors a second now. Bad news: look at the board. One server can't keep up, and replies take over a second.`,
          `You could buy one bigger computer. But big computers get expensive fast, and there is always a biggest one. The usual answer is to add <b>more servers</b> and share the visitors between them.`,
          `Sharing needs someone at the door. That is the <b>load balancer</b>. Every visitor arrives there, and it passes each one to a server that is free, like a host seating guests at a restaurant.`,
        ],
        tasks: [
          { text: `Add the <b>Load balancer</b> to the board`, target: 'tray:lb', hint: `Drag it from "Add to your design" onto the board, or just click it.`, test: (x) => x.has('lb') && x.M.viaLb },
          { text: `Click the <b>App server</b> and add servers until replies are fast again`, target: 'app', ctl: 'set.n', hint: `Press + next to "How many servers". Two should be enough.`, hold: 3,
            test: (x) => x.c.app.n >= 2 && x.M.viaLb && x.M.reads >= 4000 && x.M.p99 < 100 },
        ],
        adds: ['lb'], unlock: ['app.n'],
        gauges: ['speed', 'busy', 'answered'],
        done: {
          learned: [
            `That is <b>scaling out</b>: more servers side by side, with a load balancer in front. It works because the app servers keep nothing to themselves. Every link lives in the database, so any server can answer any visitor.`,
            `One honest surprise from the real lab: three servers did not handle three times as much as one. They shared a laptop and got in each other's way. More servers help, but always measure how much.`,
          ],
          words: [['Scaling out', 'Adding more servers side by side. Also called horizontal scaling.'], ['Load balancer', 'The front door that shares visitors between servers.'], ['Stateless', 'A server that keeps nothing to itself between requests, so any server can take any request.']],
          say: `The app servers are stateless, so I can scale them out behind a load balancer.`,
          lab: `One server took 3,300 reads a second. Three took 6,000, not 9,900, because they shared one laptop.`,
        },
        start: () => mk(FIRST, { client: visitors(4000) }),
      },
      {
        id: 'crash', level: 0, short: 'Lose a server',
        title: 'What happens when a server crashes?',
        intro: [
          `Computers fail. Disks die, programs crash, someone trips over a cable. With servers running day and night, one of them will go down sooner or later. What matters is what your visitors see when it does.`,
          `You have three servers and 5,500 visitors a second. Let's pull the plug on one.`,
        ],
        tasks: [
          { text: `Click the <b>App servers</b> and press <b>Crash one server</b>`, target: 'app', ctl: 'act.kill', hold: 2, test: (x) => dead(x) && x.M.viaLb && x.M.readErr === 0 },
          { text: `Two servers are left, and they are struggling. Add a spare, so replies are fast even with one down`, target: 'app', ctl: 'set.n', hint: `Press + to add a fourth server. Leave the crashed one off.`, hold: 3,
            test: (x) => dead(x) && x.M.usable >= 3 && x.M.reads >= 5000 && x.M.p99 < 100 },
        ],
        unlock: ['app:kill'],
        gauges: ['errors', 'speed', 'busy'],
        done: {
          learned: [
            `Did you see the errors? There were none. The load balancer noticed the dead server within moments and sent everyone to the other two. Nobody got an error page.`,
            `But two servers could not carry the work of three, so replies got slow. That is why teams run <b>one more server than they need</b>. When one fails, nobody notices.`,
          ],
          words: [['Redundancy', 'Having a spare, so that one failure does not hurt.'], ['N+1', 'Running one more of something than you need.'], ['Health check', 'How a load balancer notices that a server has stopped answering.']],
          say: `I'd run N+1 app servers, so we can lose one at peak and still meet the latency goal.`,
          lab: `With one of three servers killed at 6,000 reads a second, nobody got an error, but p99 went from 93 ms to 1.3 seconds.`,
        },
        start: () => mk(SCALED, { client: visitors(5500), app: { n: 3 } }),
      },
      {
        id: 'cache', level: 1, short: 'Remember the answers',
        title: 'Why ask the database the same question twice?',
        intro: [
          `Look at the database. It answers about 4,000 lookups every second, and they are the same questions over and over. Where a link leads almost never changes.`,
          `A <b>cache</b> is a small, very fast memory that sits beside the app. The app checks the cache first. Only when the answer isn't there does it ask the database, and then it leaves the answer in the cache for next time.`,
          `It is like keeping the phone numbers you call most on a sticky note, so you don't open the phone book each time.`,
        ],
        tasks: [
          { text: `Add the <b>Cache</b> to the board`, target: 'tray:cache', hint: `Drag it from "Add to your design" onto the board, or just click it.`, test: (x) => x.M.cacheState === 'up' },
          { text: `Watch <b>Answered from memory</b> climb past 50%. The cache starts empty and learns as visitors arrive`, hint: `This one only takes patience, about 20 seconds. Watch the database lookups fall at the same time.`, test: (x) => x.M.hit > 0.5 },
        ],
        adds: ['cache'],
        gauges: ['memory', 'dbwork', 'speed'],
        done: {
          learned: [
            `The cache keeps filling until almost every click is answered from memory, and the database has next to nothing to do. That matters, because the database is the hardest part of a system to make bigger.`,
            `One thing to remember: the cache made the database's job easier. The app servers still handle every visitor, so the cache did not let them serve more people.`,
          ],
          words: [['Cache', 'A fast memory for answers you have already looked up.'], ['Cache hit', 'The answer was in the cache.'], ['Cache miss', 'It wasn\'t, so the app asked the database and saved the answer.'], ['Cache-aside', 'This whole pattern: check the cache, fall back to the database, then fill the cache.']],
          say: `Reads go through a cache-aside layer. A link almost never changes, so the hit rate will be very high and the database stays quiet.`,
          lab: `At 5,000 requests a second, the cache took Postgres from 77% busy to 6%. A cached link takes 177 bytes.`,
        },
        start: () => mk(SCALED, { client: visitors(4000), app: app() }),
      },
      {
        id: 'cache-down', level: 1, short: 'Lose the cache',
        title: 'What if the cache disappears?',
        intro: [
          `The cache does nearly all the lookups now. That feels great, and it is also a trap: you have started to depend on it.`,
          `A cache keeps everything in memory. When it restarts, it comes back empty. And like any computer, it can crash. Let's see what your visitors get when it does.`,
        ],
        tasks: [
          { text: `Click the <b>Cache</b> and press <b>Switch it off</b>`, target: 'cache', ctl: 'act.stop', hold: 1, test: (x) => x.M.cacheState === 'down' && x.M.readErr > 100 },
          { text: `Every visitor is getting an error. Click the <b>App servers</b> and choose <b>Ask the database instead</b>`, target: 'app', ctl: 'set.fallback', hold: 3,
            test: (x) => x.c.app.fallback && x.M.cacheState === 'down' && x.M.readErr === 0 },
          { text: `Switch the <b>Cache</b> back on, and watch it fill up again`, target: 'cache', ctl: 'act.start', test: (x) => x.M.cacheState === 'up' && x.M.hit > 0.01 },
        ],
        unlock: ['cache:stop', 'app.fallback'], warm: true,
        gauges: ['errors', 'memory', 'dbwork'],
        done: {
          learned: [
            `With no plan B, losing the cache took the whole site down, even though every link was safe in the database the whole time.`,
            `With a plan B, the app simply asks the database. That is slower, but nobody sees an error. A cache should make things faster. It should never be something you can't live without.`,
          ],
          words: [['Fallback', 'What a program does when the thing it wanted is not available.'], ['Circuit breaker', 'After a few failures, stop asking the broken part for a while, instead of waiting on it every time.'], ['Cold cache', 'A cache that has just started and is still empty.']],
          say: `The cache is an optimization, not a dependency. On a cache error we fall back to the database, with a circuit breaker so we don't keep waiting on a dead cache.`,
          lab: `Before the fix, stopping Redis failed every read, and p99 hit 3 seconds. After it there were no errors, and Postgres took about 2,000 reads a second on its own.`,
        },
        start: () => mk(CACHED, { client: visitors(4000), app: app() }),
      },
      {
        id: 'clicks', level: 1, short: 'Count the clicks',
        title: 'How do you count every click without slowing anyone down?',
        intro: [
          `Your users want to know how often their link gets clicked. The simple way is to add 1 in the database on every click. But then every visitor waits while the database saves something, and saving is the slow part.`,
          `A better way: write a quick note that says "count this click", drop it in a <b>queue</b>, and send the visitor on their way. A separate <b>click counter</b> works through the notes in the background, many at a time.`,
        ],
        tasks: [
          { text: `Add the <b>Click queue</b>`, target: 'tray:queue', test: (x) => x.has('queue') && x.wired('app', 'queue') },
          { text: `Add the <b>Click counter</b>`, target: 'tray:worker', hold: 2, test: (x) => x.M.counting && x.M.counted > 0.8 * x.M.redirects },
          { text: `Click the <b>Click counter</b> and press <b>Switch it off</b>. Watch the clicks wait safely in the queue`, target: 'worker', ctl: 'act.stop', test: (x) => !x.D.up.worker && x.M.backlog > 5000 && x.M.readErr === 0 },
          { text: `Switch it back on, and watch it catch up`, target: 'worker', ctl: 'act.start', hold: 1, test: (x) => x.D.up.worker && x.M.counting && x.M.backlog < 3000 && x.D.tot.counted > 5000 },
        ],
        adds: ['queue', 'worker'], unlock: ['worker:stop'], warm: true,
        gauges: ['waiting', 'counted', 'speed'],
        done: {
          learned: [
            `While the counter was off, visitors noticed nothing. Their clicks waited in the queue. When the counter came back, it worked through thousands in about a second, and not one click was lost.`,
            `This idea shows up everywhere: do the urgent part now, and put the rest in a queue for later. Sending emails, resizing photos, counting clicks.`,
          ],
          words: [['Queue', 'A waiting line for jobs that can be done a little later.'], ['Asynchronous', 'Done in the background, so the visitor does not wait for it.'], ['Batching', 'Doing many small jobs in one go, which is much cheaper than one at a time.']],
          say: `Click counting is asynchronous. The redirect only puts an event on a queue, and a worker batches the counts into the database.`,
          lab: `With the worker off for 30 seconds, 53,065 clicks waited in the queue. Once it was back, it caught up in 0.94 seconds.`,
        },
        start: () => mk(CACHED, { client: visitors(4000), app: app(SAFE) }),
      },
      {
        id: 'flood', level: 1, short: 'Stop a spammer',
        title: 'What if someone floods you with fake links?',
        intro: [
          `Not every visitor is friendly. Sooner or later someone writes a small program that creates thousands of fake links a second. Maybe to cause trouble, maybe by accident.`,
          `Creating a link is the expensive kind of request: it has to be saved for good. A flood of them slows the site down for everyone and fills your database with junk.`,
        ],
        tasks: [
          { text: `Click the <b>Visitors</b> and start a spammer: <b>3,000 a second</b>`, target: 'client', ctl: 'set.flood', hold: 2, test: (x) => x.M.flood > 0 && x.M.floodStored > 1000 && x.M.p99 > 100 },
          { text: `Click the <b>App servers</b> and switch on <b>Limit how fast one person can create links</b>`, target: 'app', ctl: 'set.limiter', hold: 3,
            test: (x) => x.M.flood > 0 && x.M.refusedApp > 1000 && x.M.floodStored < 5 },
        ],
        unlock: ['client.flood', 'app.limiter'], warm: true,
        gauges: ['junk', 'speed', 'busy'],
        done: {
          learned: [
            `The limit works like a doorman. Each person may create a few links quickly, and then has to slow down. The spammer is turned away before anything gets saved, and replies are fast again for everyone else.`,
            `Two things to notice. The fake links saved before you switched it on are still in your database: cleaning up is much harder than stopping a flood at the door. And look how busy the servers still are. Saying no is quick, but it is not free. Big sites turn floods away even earlier, before they reach the servers at all. You can try that later with the Edge block in Free build.`,
          ],
          words: [['Rate limit', 'A cap on how many requests one person can make in a given time.'], ['Token bucket', 'A common way to do it: everyone gets a small bucket of tokens that refills slowly, and each request spends one.'], ['Abuse', 'Use of your system that hurts it or its users, on purpose or by accident.']],
          say: `Writes are rate limited per client with a token bucket, so one abusive client can't slow down everyone else.`,
          lab: `An unlimited flood of 3,000 writes a second stored 170,644 junk links in a minute and pushed p99 to 1.4 seconds. With the limit on, 59 got through.`,
        },
        start: () => mk(COUNTED, { client: visitors(4000), app: app(SAFE) }),
      },
      {
        id: 'copy', level: 2, short: 'Copy the database',
        title: 'What if the database dies?',
        intro: [
          `You have spare app servers. The cache can vanish and nobody notices. But one block has no spare at all: the database. It holds every link. If it dies, nobody can create a link. If its disk dies, the links are gone for good.`,
          `The fix is a <b>copy</b>: a second database that receives every change a moment after the first one makes it.`,
        ],
        tasks: [
          { text: `Add the <b>Database copy</b>`, target: 'tray:replica', test: (x) => x.M.repl && x.wired('app', 'replica') },
          { text: `Click the <b>Database</b> and press <b>Crash it</b>`, target: 'db', ctl: 'act.kill', hold: 2, test: (x) => !x.M.primaryOk && x.M.writeErr > 0 && x.M.readErr === 0 },
          { text: `People can still click links, but nobody can create one. Press <b>Start it again</b>`, target: 'db', ctl: 'act.start', hold: 1, test: (x) => x.D.up.db && x.M.primaryOk && x.M.writeErr === 0 },
        ],
        adds: ['replica'], unlock: ['db:kill'], warm: true,
        gauges: ['clicksok', 'newfail', 'waiting'],
        done: {
          learned: [
            `With the copy in place, a dead database is no longer a disaster. Every link is safe in two places, and clicks kept working because the cache and the copy could still answer them.`,
            `But creating links stopped until you pressed the button yourself. The copy was ready the whole time, and nobody told it to take over. That is the next mission.`,
          ],
          words: [['Replication', 'Keeping a second database up to date with every change in the first.'], ['Primary', 'The database in charge: the one that accepts new data.'], ['Standby', 'The copy that follows the primary. Also called a replica.'], ['Single point of failure', 'A part with no spare. If it dies, the system stops.']],
          say: `The database is a single point of failure, so I'd add a standby that replicates from the primary and can also serve reads.`,
          lab: `With the primary stopped, reads carried on with no errors. Writes failed until it was started again, and recovered about 60 ms after Postgres was ready.`,
        },
        start: () => mk(COUNTED, { client: visitors(4000), app: app(FAIR) }),
      },
      {
        id: 'failover', level: 2, short: 'Switch over by itself',
        title: 'It is 3 a.m. Who switches to the copy?',
        intro: [
          `Last time, you noticed the database was down and brought it back yourself. In real life that happens at 3 a.m., and every minute you spend waking up is a minute nobody can create a link.`,
          `A <b>watchdog</b> does that job for you. It checks the database every second. If three checks in a row go unanswered, it makes sure the old database is really off, and puts the copy in charge.`,
        ],
        tasks: [
          { text: `Add the <b>Watchdog</b>`, target: 'tray:watcher', test: (x) => x.M.watching },
          { text: `Click the <b>Database</b> and press <b>Crash it</b>. This time, don't fix anything`, target: 'db', ctl: 'act.kill', test: (x) => x.D.flags.autoFailover },
          { text: `The copy is in charge now. Click the old <b>Database</b> and press <b>Start it again</b>. It comes back as the new copy`, target: 'db', ctl: 'act.start', hold: 1,
            test: (x) => x.D.flags.autoFailover && x.D.up.db && x.D.up.replica && x.M.inSync },
        ],
        adds: ['watcher'], warm: true,
        gauges: ['newfail', 'clicksok', 'waiting'],
        done: {
          learned: [
            `About three seconds. That is how long creating links was broken, and no human had to wake up. This is called a <b>failover</b>.`,
            `Why does the watchdog switch the old database off first? Imagine it was only slow, not dead. Then two databases would both believe they are in charge, and they would disagree about which links exist.`,
            `Good to know: the copy runs a moment behind. If the main database dies at the wrong instant, the last few links may not have reached the copy yet. You can close that gap by making every save wait for the copy, and the price is slower saves.`,
          ],
          words: [['Failover', 'Switching to the spare when the main one dies.'], ['Fencing', 'Making sure the old primary is really off before the copy takes charge.'], ['Split brain', 'Two databases that both believe they are in charge.'], ['Replication lag', 'How far behind the copy is.']],
          say: `Failover is automatic: a watcher health-checks the primary, fences it, and promotes the standby. With asynchronous replication we accept losing the last moment of writes.`,
          lab: `With 3 missed checks, writes were down for about 3.2 seconds. Nothing was lost while the standby was up to date. Held 5 seconds behind, it lost the links saved in those 5 seconds.`,
        },
        start: () => mk(COPIED, { client: visitors(4000), app: app(FAIR) }),
      },
      {
        id: 'shards', level: 2, short: 'Split the database',
        title: 'What if one database isn\'t big enough?',
        intro: [
          `So far every link lives in one database, with a copy beside it. One day there may be too many links for one computer's disk, or too many new links a second for one computer to save.`,
          `<b>Sharding</b> splits the data across several smaller databases. Each link lives on exactly one of them, and the app can work out which from the link's short code. Think of one fat phone book split into three volumes: A to H, I to P, Q to Z.`,
          `A note about this lab: its shards have no copies or watchdog yet, so those two blocks take a rest during this mission. In real life every shard gets its own.`,
        ],
        tasks: [
          { text: `Click the <b>Database</b> and choose <b>3 smaller ones (shards)</b>`, target: 'db', ctl: 'set.shards', hold: 2, test: (x) => x.M.sharded && x.M.k >= 3 && x.M.on && x.M.writeErr === 0 && x.M.writeOk > 0 },
          { text: `Switch one of the three shards off`, target: 'db', ctl: 'act.stop', hold: 2, test: (x) => x.M.sharded && share(x.M.writeErr, x.M.writes) > 0.2 && share(x.M.writeErr, x.M.writes) < 0.5 },
          { text: `Only about a third of new links fail. Switch the shard back on`, target: 'db', ctl: 'act.start', hold: 1, test: (x) => x.M.sharded && shardsUp(x) && x.M.writeErr === 0 },
        ],
        unlock: ['db.shards', 'db:stop'], warm: true,
        gauges: ['newfail', 'dbwork', 'clicksok'],
        done: {
          learned: [
            `Each shard holds a third of the links and does a third of the work. When one went down, only the new links that belonged there failed. The rest carried on.`,
            `Now the honest part. Sharding makes almost everything else harder: adding a shard means moving data, and any question that spans all the links gets slow. And this system doesn't need it. People create about 40 links a second here, and one database in the lab handled 9,300.`,
            `So for the last mission you go back to one database and its copy. Knowing when to leave something out is a design skill too.`,
          ],
          words: [['Shard', 'One of several smaller databases that together hold all the data.'], ['Shard key', 'The value that decides which shard a record lives on. Here it is the short code.'], ['Consistent hashing', 'A way to pick shards so that adding one moves only a small share of the data.']],
          say: `One Postgres handles this write load with room to spare, so I wouldn't shard yet. If we had to, I'd shard by short code with consistent hashing.`,
          lab: `With one of 3 shards stopped, about 1 write in 3 failed and reads carried on. Adding a fourth shard with a hash ring moved 25% of the links in 6 seconds, with no errors.`,
        },
        start: () => mk(GUARDED, { client: visitors(4000), app: app(FAIR) }),
      },
      {
        id: 'peak', level: 2, short: 'The big day',
        title: 'Can it survive the big day?',
        intro: [
          `A famous account just shared one of your links. Traffic is about to triple, from 4,000 visitors a second to 12,000. This is the moment the whole design was built for.`,
          `You are back to one database, with its copy and its watchdog. Everything you built is on the board. Get through the rush, and then survive two failures while it is happening.`,
        ],
        tasks: [
          { text: `Turn the <b>Visitors</b> up to 12,000 a second`, target: 'rate', test: (x) => x.M.reads >= 12000 },
          { text: `Click the <b>App servers</b> and add servers until replies are fast again`, target: 'app', ctl: 'set.n', hint: `Each server handles about 2,200 visitors a second here. Six only just keep up. Seven leave some room.`, hold: 3, test: (x) => x.M.readOk >= 11900 && x.M.p99 < 100 },
          { text: `Now <b>crash one server</b>. If replies get slow, add a spare`, target: 'app', ctl: 'act.kill', hint: `With one down, the rest only just keep up. One more server gives them room.`, hold: 4, test: (x) => dead(x) && x.M.readOk >= 11900 && x.M.p99 < 100 },
          { text: `Last one. Crash the <b>Database</b> in the middle of the rush, and let the watchdog handle it`, target: 'db', ctl: 'act.kill', hold: 2,
            test: (x) => x.D.flags.autoFailover && x.M.reads >= 12000 && x.M.primaryOk && x.M.writeErr === 0 && x.M.readErr === 0 },
        ],
        warm: true,
        gauges: ['speed', 'errors', 'busy'],
        done: {
          title: 'You built a link shortener!',
          learned: [
            `12,000 visitors a second, a crashed server and a dead database, and your visitors kept clicking.`,
            `Look at the board. Every block is there because of a question you asked. What if there are more visitors? What if this part dies? What should nobody have to wait for? Asking those questions is what system design is. The blocks are just the answers.`,
            `Where next? Switch to <b>Free build</b> at the top to try the ideas this course skipped, like an edge cache or a cache that is too small. And if you want real numbers, the lab runs this same design in Docker.`,
          ],
          words: [['Peak load', 'The busiest moment your system must survive.'], ['Capacity planning', 'Working out how much of everything you need for that moment, plus spares.']],
          say: `At 3 times normal traffic the design holds with one app server down and during a database failover, because every tier has a spare.`,
          lab: `The lab plans for 4,000 reads a second on a normal day and 12,000 at peak. On one laptop it measured up to about 6,000. Past that, this page extends those numbers.`,
        },
        start: () => mk(GUARDED, { client: visitors(4000), app: app(FAIR) }),
      },
    ],

    // Free build: everything unlocked, with the promises a finished design should keep.
    free: {
      intro: `Every block, every choice and every way to break things is unlocked. Build what you like and see how it holds up.`,
      promises: [
        { text: 'Replies are fast', test: (x) => (!x.M.on ? 'idle' : x.M.p99 == null ? 'bad' : x.M.p99 < 100 ? 'ok' : 'bad') },
        { text: 'Nobody gets an error', test: (x) => (!x.M.on ? 'idle' : share(x.M.readErr + x.M.writeErr, x.M.reads + x.M.writes) < 0.01 ? 'ok' : 'bad') },
        { text: 'Every click is counted', test: (x) => (!x.M.on ? 'idle' : x.M.counting && x.M.edgeAnswered < 1 && x.M.dropped < 1 ? 'ok' : 'bad') },
        { text: 'Nobody can guess the next link', test: (x) => (x.c.app.codes === 'random' ? 'ok' : 'bad') },
        { text: 'A dead database fixes itself', test: (x) => (!x.M.sharded && x.M.watching && x.M.repl && x.M.inSync ? 'ok' : 'bad') },
      ],
      ideas: [
        ['A cache that is too small', 'Click the Cache and let it remember only 1 link in 12. Then click the Visitors and switch between "all links equally" and "mostly a few popular ones".'],
        ['Answer links at the edge', 'Add the Edge and let it answer popular links. Replies get faster. Now look at how many clicks get counted.'],
        ['A slow cache', 'Click the Cache and make it slow. Then change how long the app waits for it.'],
        ['Links a stranger can guess', 'Click the App servers and press "Guess nearby links". Try it with codes that count up, then with random ones.'],
        ['Never lose a link', 'Hold the copy 5 seconds behind and crash the database. Then make saves wait for the copy, and try again.'],
        ['A fourth shard', 'With 3 shards, add a fourth and see how many links have to move.'],
      ],
      presets: [
        ['The smallest design', () => mk(FIRST, { client: visitors(1000) }, { at: SPREAD })],
        ['The finished course design', () => mk(GUARDED, { client: visitors(4000), app: app(FAIR) })],
        ['The real lab today', () => mk(['client', 'edge', 'lb', 'app', 'db', 'cache', 'queue', 'worker'],
          { client: visitors(2000), app: { n: 3, redisTimeout: 50, fallback: true, limiter: true, codes: 'random' }, db: { shards: 3 } })],
      ],
    },
  };
})();
