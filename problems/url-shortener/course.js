// The link shortener, as a course: small missions that grow one design. Each asks
// one question, adds one idea, and ends with what you measured.
//
// Everything runs for real: the conductor starts these blocks as containers
// (lab.compose.yaml in this folder). How many visitors a mission sends depends on
// your computer: K.one is how many visitors one app server handles on it, measured
// when the lab first starts, and K.max is how many your computer can send in all.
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
  const visitors = (reads) => ({ reads });

  const dead = (x) => x.D.appState.slice(0, x.c.app.n).some((s) => s === 'crashed');
  // Replies are fast, and there were replies to measure. (With none, p99 is null, and
  // JavaScript calls null less than 100.)
  const fast = (x) => x.M.p99 != null && x.M.p99 < 100;
  const share = (part, all) => (all > 0 ? part / all : 0);
  const x100 = (v) => Math.round(v / 100) * 100;   // "about": the count runs a second or so behind
  const middle = (xs) => (xs && xs.length ? xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)] : null);
  // A queue this long is not behind: the counter takes notes out about twice a second.
  const caughtUp = (x) => x.M.backlog < Math.max(3000, 2 * x.M.reads);

  const num = (v) => Math.round(v).toLocaleString('en-US');
  const ms = (v) => (v == null ? '–' : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`);
  const pct = (v) => `${v > 99.5 && v < 100 ? v.toFixed(1) : Math.round(v)}%`;
  const secs = (v) => (v < 10 ? `${v.toFixed(1)} s` : `${Math.round(v)} s`);
  // Round numbers of visitors, sized to this computer.
  const nice = (v) => (v < 1000 ? Math.max(50, Math.round(v / 50) * 50) : Math.round(v / 100) * 100);
  const one = (K) => K.one || 500;
  const rate = {
    hello: (K) => nice(0.3 * one(K)),
    limit: (K) => nice(0.4 * one(K)),
    push: (K) => nice(0.8 * one(K)),
    scale: (K) => nice(1.3 * one(K)),
    // Two servers at about 70% each: one alone is well past its limit, and two still fit
    // in a computer's fast cores (with three, a Mac with efficiency cores ran out of fast ones).
    crash: (K) => Math.min(nice(1.4 * one(K)), nice(0.8 * (K.max || 3 * one(K)))),
  };
  // An ordinary day from mission 5 on: what mission 4 ended with. Three servers carry it
  // at about half busy each, so one can restart or crash without anyone waiting.
  rate.normal = rate.crash;
  // A spammer: half of what one server can answer, but as new links, and saving a link
  // is several times the work of a click. Enough to fill three servers that were about
  // two thirds busy, and few enough that the same servers can still turn every one away.
  rate.spam = (K) => nice(0.5 * one(K));
  // The big day: a quiet morning, then three times as many visitors. The rush is the most
  // the course ever sends, and it is sized to what one computer can play with every block
  // running at once: the visitors, two doors, up to six servers, the cache, the queue, the
  // counter and two databases. (A 12-core laptop carried about twice one server's limit
  // that way, and no more, however many servers it had.)
  rate.quiet = (K) => Math.min(nice(0.6 * one(K)), nice((0.8 * (K.max || 3 * one(K))) / 3));
  rate.rush = (K) => 3 * rate.quiet(K);
  // How busy each server would be if one more stopped and the others shared its visitors.
  const oneDown = (x) => (x.M.viaLb && x.M.usable >= 2 ? (x.M.cpu * x.M.usable) / (x.M.usable - 1) : null);

  Lab.SCENARIO = {
    id: 'url-shortener',
    name: 'Build a link shortener',
    levels: ['Make it work', 'Make it fast', 'Make it survive'],
    // How many fake links a second the spammer on the Visitors block tries to create.
    flood: rate.spam,

    // The numbers under the board. Each mission shows the three that matter to it.
    // verdict: how the number is doing, as a tone and a word.
    gauges: {
      speed: {
        label: 'Slowest replies', value: (x) => (x.M.on ? x.M.p99 : null), show: ms, goal: 100,
        help: 'How long the unluckiest 1 in 100 visitors waited for a reply over the last few seconds. Engineers call it p99 latency. The goal here is under 100 ms, a tenth of a second.',
        verdict: (v, x) => (!x.M.on ? ['', 'paused'] : v == null ? ['bad', 'nobody gets a reply'] : v < 100 ? ['good', 'fast'] : ['bad', 'too slow']),
      },
      busy: {
        label: 'How busy each server is', value: (x) => x.M.cpu, show: pct, max: 100,
        help: 'How much of its share of your computer a server is using. Near 100% it has no room left, and visitors start waiting in line.',
        verdict: (v) => (v < 75 ? ['good', 'room to spare'] : v < 95 ? ['warn', 'working hard'] : ['bad', 'maxed out']),
      },
      answered: {
        label: 'Visitors answered', value: (x) => (x.M.on ? Math.min(100, 100 * share(x.M.readOk + x.M.writeOk, x.M.reads + x.M.writes)) : null), show: pct, max: 100,
        help: 'Out of everyone who arrived, how many got a proper reply.',
        verdict: (v, x) => (!x.M.on ? ['', 'paused'] : v >= 98 ? ['good', 'everyone'] : v >= 90 ? ['warn', 'some are left waiting'] : ['bad', 'many are left waiting']),
      },
      errors: {
        label: 'Errors a second', value: (x) => x.M.readErr + x.M.writeErr, show: num,
        help: 'Visitors who got an error page instead of what they asked for.',
        verdict: (v) => (v < 0.5 ? ['good', 'none'] : ['bad', 'visitors see error pages']),
      },
      dbwork: {
        label: 'Database lookups a second', value: (x) => x.M.tx.db + x.M.tx.replica, show: num,
        help: 'How many questions the database answered every second, counted by Postgres itself. With a database copy on the board, it is the two of them together.',
        verdict: () => ['', ''],
      },
      memory: {
        label: 'Answered from memory', value: (x) => (x.M.hit == null ? null : x.M.hit * 100), show: pct, max: 100,
        help: 'The share of lookups the cache answered by itself over the last few seconds, without asking the database. The cache counts them itself. Engineers call it the cache hit rate. With the limit on new links switched on, the cache counts the limit\'s own checks here too.',
        verdict: (v, x) => (x.M.cacheState === 'none' ? ['', 'no cache yet'] : v == null ? ['', x.M.cacheState === 'up' ? 'waiting for visitors' : x.M.cacheState === 'down' ? 'the cache is off' : 'the cache is starting'] : v > 90 ? ['good', 'nearly everything'] : ['', 'the cache is filling up']),
      },
      waiting: {
        label: 'Clicks waiting to be counted', value: (x) => (x.M.queueState === 'none' ? null : x.M.backlog), show: num,
        help: 'Notes sitting in the click queue, counted by the queue itself. They are safe there until the click counter gets to them.',
        verdict: (v, x) => (x.M.queueState === 'none' ? ['', 'no queue yet'] : x.M.queueState !== 'up' ? ['', x.M.queueBooting ? 'the queue is starting' : 'the servers are restarting']
          : !caughtUp(x) ? ['warn', 'piling up'] : x.M.workerState === 'none' ? ['', 'nobody is counting yet'] : x.M.workerState !== 'up' ? ['', 'the counter is not running']
          : x.M.counted > 0 || v < 1 ? ['good', 'all caught up'] : ['', 'not being counted right now']),
      },
      counted: {
        label: 'Clicks counted so far', value: (x) => (x.M.workerState === 'none' ? null : x.D.tot.counted), show: num,
        help: 'Clicks the click counter has added up in the database since this mission started. The database gives the total itself.',
        verdict: (v, x) => (x.M.workerState === 'none' ? ['', 'no counter yet'] : x.M.workerState === 'down' ? ['', 'the counter is off']
          : x.M.counted > 0 ? ['good', `${num(x.M.counted)} a second`] : ['', x.M.workerState === 'starting' ? 'the counter is starting' : 'nothing to count']),
      },
      clickfail: {
        label: 'Clicks failing a second', value: (x) => (x.M.on ? x.M.readErr : null), show: num,
        help: 'Visitors who clicked a short link and got an error page instead of the page they wanted. Counted at the front door, every second.',
        verdict: (v, x) => (!x.M.on ? ['', 'paused'] : v < 0.5 ? ['good', 'none'] : x.M.dbDownFor > 0 && x.has('cache') ? ['bad', 'links not in the cache'] : ['bad', 'visitors see error pages']),
      },
      newfail: {
        label: 'New links failing a second', value: (x) => (x.M.on ? x.M.writeErr : null), show: num,
        help: 'Visitors who tried to create a short link and got an error instead. Counted at the front door, every second.',
        verdict: (v, x) => (!x.M.on ? ['', 'paused'] : v < 0.5 ? ['good', 'none'] : x.M.writeOk < 1 ? ['bad', 'every one fails'] : ['warn', 'some fail']),
      },
      nolead: {
        label: 'Time with no database in charge', value: (x) => x.M.leaderGap, show: secs,
        help: 'How long nobody could save a new link, the last time it happened: from the moment the database stopped until a database was in charge again. While it is happening, this page counts the seconds. After a watchdog has switched, it is the watchdog\'s own timing.',
        verdict: (v, x) => (x.M.noLeader ? ['bad', 'and counting'] : v == null ? ['good', 'it has not happened'] : ['', 'the last time it happened']),
      },
      shardwork: {
        label: 'Work on the busiest shard', value: (x) => (x.M.shardState === 'up' || x.M.shardState === 'down' ? 100 * share(Math.max(0, ...x.M.tx.shards), x.M.tx.shards.reduce((a, b) => a + b, 0)) : null), show: pct, max: 100,
        help: 'Out of all the lookups and saves on the shards, the share that the busiest shard handles. Each shard counts its own. With three shards and an even split, it is about a third.',
        verdict: (v, x) => (x.M.shardState === 'none' ? ['', 'no shards yet'] : x.M.shardState === 'starting' ? ['', 'the shards are starting'] : x.M.shardState === 'down' ? ['warn', 'one shard is off']
          : v == null || !x.M.on ? ['', 'waiting for visitors'] : v < 45 ? ['good', 'an even split'] : ['warn', 'uneven']),
      },
      spare: {
        label: 'With one server down', value: (x) => (x.M.on ? oneDown(x) : null), show: pct, max: 100,
        help: 'How busy each of your servers would be if one of them crashed right now, and the others had to share its visitors. The lab works it out from how busy they are at the moment: 4 servers that are each 60% busy would be 3 servers that are each 80% busy. Under 90%, the ones left can carry everyone.',
        verdict: (v, x) => (!x.M.on ? ['', 'paused'] : v == null ? ['bad', 'there is no other server'] : v < 90 ? ['good', 'the others could carry it'] : ['bad', 'the others would be full']),
      },
      junk: {
        label: 'Fake links saved', value: (x) => x.D.tot.junk, show: num,
        help: 'Fake links the spammer got saved, and that are still in your database. Counted at the front door. They stay there until someone cleans them up. (The lab does that when a mission starts.)',
        verdict: (v, x) => (x.M.floodStored >= 1 ? ['bad', `${num(x.M.floodStored)} more every second`] : v < 1 ? ['good', 'none']
          : x.M.flood > 0 && x.M.refusedApp >= 1 ? ['warn', 'hardly any new ones'] : ['warn', 'still in the database']),
      },
      blocked: {
        label: 'Fake links turned away a second', value: (x) => x.M.refusedApp, show: num,
        help: 'Requests to create a link that your app servers refused, because one person sent too many. Counted at the front door.',
        verdict: (v, x) => (v >= 1 ? (x.M.limiterLive ? ['good', 'the limit is working'] : ['warn', 'on some servers so far']) : x.M.flood > 0 ? ['bad', 'nothing stops the spam'] : ['', '']),
      },
    },
    freeGauges: ['speed', 'errors', 'busy', 'memory', 'dbwork', 'waiting', 'counted', 'junk', 'blocked'],

    // What the buttons for breaking and fixing things say, and what to watch after.
    actions: {
      'app:kill': ['Crash one server', 'Watch the errors and the slowest replies. Behind a load balancer, visitors go to the servers that are left.'],
      'app:start': ['Start them again', 'The crashed servers start up again. It takes a few seconds.'],
      'cache:stop': ['Switch it off', 'Watch the errors. The links are all still in the database. Do visitors still get them?'],
      'cache:start': ['Switch it back on', 'The cache starts again with nothing in it. Watch it fill up.'],
      'worker:stop': ['Switch it off', 'Watch the clicks waiting. Visitors should notice nothing.'],
      'worker:start': ['Switch it back on', 'It works through everything that waited, many clicks at a time.'],
      'db:kill': ['Crash it', 'Watch the numbers under the board. Which visitors still get what they came for?'],
      'db:start': ['Start it again', 'The database checks its files and starts again. That takes a second or two, and the app servers find it by themselves.'],
      'db:shardoff': ['Switch one shard off', 'Watch New links failing. Is it every new link this time, or only some?'],
      'db:shardon': ['Switch it back on', 'The shard starts again with its links still on its disk. Watch the click counter work through everything that waited.'],
    },

    missions: [
      {
        id: 'hello', level: 0, short: 'Say hello',
        title: 'What happens when someone clicks a short link?',
        intro: (K) => [
          `Welcome! You are going to build a link shortener like Bitly, one small piece at a time. It turns a long web address into a short one, and sends anyone who clicks the short one to the right page.`,
          `On the board is the smallest design that can work. <b>Visitors</b> send requests. An <b>app server</b> answers them. A <b>database</b> remembers every link.`,
          `None of it is pretend. Each block is a real program running on your computer, and the visitors are ${num(rate.hello(K))} real requests a second. Nothing can break for real, though: it's all yours, and it starts fresh whenever you like.`,
        ],
        tasks: [
          { text: `Press <b>Send visitors</b> and watch the dots travel`, target: 'run', hint: `The button is just above the board. The visitors take a few seconds to arrive.`, test: (x) => x.M.on && x.M.readOk > 0 },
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
          yours: (K, R) => `${num(R.rate || rate.hello(K))} visitors a second reached your app server, which was ${pct(R.busy || 0)} busy. The slowest replies took ${ms(R.p99)}.`,
        },
        start: (K) => mk(FIRST, { client: visitors(rate.hello(K)) }, { at: SPREAD, run: false }),
      },
      {
        id: 'limit', level: 0, short: 'Find the limit',
        title: 'How many visitors can one server handle?',
        intro: (K) => [
          `Right now ${num(rate.limit(K))} visitors arrive every second, and one server keeps up easily. But how far can it go? The only way to know is to push it.`,
          `Keep an eye on <b>Slowest replies</b> under the board. It shows how long the unluckiest visitors wait. You want it under 100 milliseconds, which is a tenth of a second.`,
        ],
        tasks: [
          { text: (K) => `Drag the <b>Visitors</b> slider up to ${num(rate.push(K))} a second`, target: 'rate', hint: `The slider is above the board. You can also click it and use the arrow keys.`, test: (x) => x.c.client.reads >= rate.push(Lab.K) && x.M.reads >= rate.push(Lab.K) && x.M.readOk > 0 },
          { text: `Keep going until <b>Slowest replies</b> goes over 100 ms`, target: 'rate', hint: (K) => `Go a little at a time and wait a few seconds after each move. It happens somewhere past ${num(one(K))}.`, hold: 2, test: (x) => x.M.usable === 1 && x.M.p99 > 100 },
        ],
        gauges: ['speed', 'busy', 'answered'],
        done: {
          learned: [
            `You found the limit. Up to a point, replies come back in a few milliseconds. A little past it, the server is busy all the time, requests start waiting in line, and the wait grows very quickly.`,
            `Notice what was fine the whole time: the database. The part that runs out first is called the <b>bottleneck</b>. Here it is the app server, so that is the part to fix.`,
          ],
          words: [['Latency', 'How long a visitor waits for a reply.'], ['p99', 'The wait of the slowest 1 in 100 visitors. Averages hide the unlucky ones, so engineers watch this instead.'], ['Bottleneck', 'The one part that runs out first and holds everything else back.']],
          say: `Before adding anything, I'd load test one server to find where it tops out and which part is the bottleneck.`,
          yours: (K, R) => (R.bestOne
            ? `Your server kept the slowest replies under 100 ms up to about ${num(R.bestOne)} visitors a second. When the lab first started, it measured about ${num(one(K))}.`
            : `When the lab first started, it measured one server's limit at about ${num(one(K))} visitors a second.`),
        },
        start: (K) => mk(FIRST, { client: visitors(rate.limit(K)) }, { at: SPREAD }),
      },
      {
        id: 'scale', level: 0, short: 'Add more servers',
        title: 'One server is full. Now what?',
        intro: (K) => [
          `Good news: people love your link shortener. ${num(rate.scale(K))} visitors a second now. Bad news: look at the board. One server can't keep up, and visitors wait in line.`,
          `You could buy one bigger computer. But big computers get expensive fast, and there is always a biggest one. The usual answer is to add <b>more servers</b> and share the visitors between them.`,
          `Sharing needs someone at the door. That is the <b>load balancer</b>. Every visitor arrives there, and it passes each one to a server that is free, like a host seating guests at a restaurant.`,
        ],
        tasks: [
          { text: `Add the <b>Load balancer</b> to the board`, target: 'tray:lb', hint: `Drag it from "Add to your design" onto the board, or just click it. It takes a second or two to start.`, test: (x) => x.has('lb') && x.M.viaLb },
          { text: `Click the <b>App server</b> and add servers until replies are fast again`, target: 'app', ctl: 'set.n', hint: `Press + next to "How many servers". Each new server takes a few seconds to start.`, hold: 4,
            test: (x) => x.c.app.n >= 2 && x.M.viaLb && x.M.usable >= 2 && x.M.reads >= rate.scale(Lab.K) && fast(x) },
        ],
        adds: ['lb'], unlock: ['app.n'],
        gauges: ['speed', 'busy', 'answered'],
        done: {
          learned: [
            `That is <b>scaling out</b>: more servers side by side, with a load balancer in front. It works because the app servers keep nothing to themselves. Every link lives in the database, so any server can answer any visitor.`,
            `Each server here gets a fixed share of your computer, the way a cloud server does, so two servers really have twice the room. Servers that share one machine without limits get in each other's way, and add less than you'd hope. Always measure.`,
          ],
          words: [['Scaling out', 'Adding more servers side by side. Also called horizontal scaling.'], ['Load balancer', 'The front door that shares visitors between servers.'], ['Stateless', 'A server that keeps nothing to itself between requests, so any server can take any request.']],
          say: `The app servers are stateless, so I can scale them out behind a load balancer.`,
          yours: (K, R) => `With ${R.n || 2} servers behind the load balancer, ${num(R.rate || rate.scale(K))} visitors a second got their replies in ${ms(R.p99)} at the slowest. One server alone tops out near ${num(one(K))}.`,
        },
        start: (K) => mk(FIRST, { client: visitors(rate.scale(K)) }),
      },
      {
        id: 'crash', level: 0, short: 'Lose a server',
        title: 'What happens when a server crashes?',
        intro: (K) => [
          `Computers fail. Disks die, programs crash, someone trips over a cable. With servers running day and night, one of them will go down sooner or later. What matters is what your visitors see when it does.`,
          `You have two servers and ${num(rate.crash(K))} visitors a second. Let's pull the plug on one. This is a real crash: the lab kills the server's process with no warning.`,
        ],
        tasks: [
          { text: `Click the <b>App servers</b> and press <b>Crash one server</b>`, target: 'app', ctl: 'act.kill', hold: 3, test: (x) => dead(x) && x.M.viaLb && x.M.readOk > 0 },
          { text: `One server is left, and it can't keep up. Add a spare, so replies are fast even with one down`, target: 'app', ctl: 'set.n', hint: `Press + to add a third server. Leave the crashed one off.`, hold: 4,
            test: (x) => dead(x) && x.M.usable >= 2 && x.M.reads >= 0.9 * rate.crash(Lab.K) && fast(x) },
        ],
        unlock: ['app:kill'],
        gauges: ['errors', 'speed', 'busy'],
        done: {
          learned: [
            `Look at the errors. The load balancer noticed the dead server straight away and sent everyone to the others. At most a handful of requests that were inside the crashed server at that moment were lost.`,
            `But one server could not carry the work of two, so replies got slow. That is why teams run <b>one more server than they need</b>. When one fails, nobody notices.`,
          ],
          words: [['Redundancy', 'Having a spare, so that one failure does not hurt.'], ['N+1', 'Running one more of something than you need.'], ['Failover', 'Moving work away from a part that failed, to one that works.']],
          say: `I'd run N+1 app servers, so we can lose one at peak and still meet the latency goal.`,
          yours: (K, R) => `When the server crashed, ${R.errors < 1 ? 'no visitor got an error' : `${num(R.errors)} request${Math.round(R.errors) === 1 ? '' : 's'} failed`}. The slowest replies went from ${ms(R.before)} to ${ms(R.worst)}, and back to ${ms(R.p99)} with a spare.`,
        },
        start: (K) => mk(SCALED, { client: visitors(rate.crash(K)), app: { n: 2 } }),
      },
      {
        id: 'cache', level: 1, short: 'Remember the answers',
        title: 'Why ask the database the same question twice?',
        intro: (K) => [
          `Look at the database. Every click asks it the same kind of question: "where does this link lead?" Popular links get asked about again and again, and the answer almost never changes.`,
          `A <b>cache</b> is a small, very fast memory that sits beside the app. The app checks the cache first. Only when the answer isn't there does it ask the database, and then it leaves the answer in the cache for next time.`,
          `It is like keeping the phone numbers you call most on a sticky note, so you don't open the phone book each time.`,
        ],
        tasks: [
          { text: `Add the <b>Cache</b> to the board`, target: 'tray:cache', hint: `Drag it from "Add to your design" onto the board, or just click it. The lab starts a real cache, then restarts your app servers one at a time so they begin using it. That takes a few seconds for each server.`, test: (x) => x.M.cacheState === 'up' },
          { text: `Watch <b>Answered from memory</b> climb past 60%. The cache starts empty and learns as visitors arrive`, hint: `This one only takes patience: up to a minute on a slow computer. Watch the database lookups fall at the same time.`, hold: 2, test: (x) => x.M.cacheState === 'up' && x.M.hit > 0.6 },
        ],
        adds: ['cache'],
        gauges: ['memory', 'dbwork', 'busy'],
        // The database's work before the cache, and what the cache had taken over when you finished.
        remember: (R, x) => {
          if (!x.M.on) return;
          if (x.M.cacheState === 'none') R.dbBefore = x.M.tx.db;
          else if (x.M.cacheState === 'up' && x.M.hit != null) { R.hit = x.M.hit; R.dbNow = x.M.tx.db; R.keys = x.M.keys; }
        },
        done: {
          learned: [
            `The cache keeps filling. Soon almost every click is answered from memory, and the database has very little left to do. That matters, because the database is the hardest part of a system to make bigger.`,
            `Look at how little the cache has to remember. A few popular links get most of the clicks, so a cache that holds only those already answers most visitors.`,
            `One thing to keep in mind: the cache made the database's job easier, not the app servers'. They still handle every visitor, so <b>How busy each server is</b> did not drop. A cache protects the database. More visitors still need more servers.`,
          ],
          words: [['Cache', 'A fast memory for answers you have already looked up.'], ['Cache hit', 'The answer was in the cache.'], ['Cache miss', 'It wasn\'t, so the app asked the database and saved the answer.'], ['Cache-aside', 'This whole pattern: check the cache, fall back to the database, then fill the cache.']],
          say: `Reads go through a cache-aside layer. A link almost never changes, so the hit rate will be very high and the database stays quiet.`,
          yours: (K, R) => (R.dbBefore != null && R.dbNow != null
            ? `Before the cache, your database answered ${num(R.dbBefore)} lookups a second. Once the cache was answering ${pct(100 * R.hit)} of clicks from memory, the database was down to ${num(R.dbNow)}. The cache was holding ${num(R.keys)} of your 100,000 links.`
            : `The cache answered ${pct(100 * (R.hit || 0))} of clicks from memory while holding ${num(R.keys || 0)} of your 100,000 links.`),
        },
        start: (K) => mk(SCALED, { client: visitors(rate.normal(K)), app: { n: 3 } }),
      },
      {
        id: 'cache-down', level: 1, short: 'Lose the cache',
        title: 'What if the cache disappears?',
        intro: [
          `The cache does most of the lookups now. That feels great, and it is also a trap: you have started to depend on it.`,
          `A cache keeps everything in memory. When it restarts, it comes back empty. And like any computer, it can stop. Let's see what your visitors get when it does.`,
        ],
        tasks: [
          { text: `Click the <b>Cache</b> and press <b>Switch it off</b>`, target: 'cache', ctl: 'act.stop', hold: 1,
            hint: `Click the Cache block on the board. The button is in the panel under the board. The lab stops the real cache, the same as a crash.`,
            test: (x) => x.M.cacheDownFor > 0 && x.M.readErr > 0.9 * x.M.reads },
          { text: `Every visitor is getting an error. Click the <b>App servers</b> and choose <b>Ask the database instead</b>`, target: 'app', ctl: 'set.fallback', hold: 3, unlock: ['app.fallback'],
            hint: `The choice is called "If the cache stops answering". The lab restarts your app servers one at a time with the new choice, so the errors stop one server at a time.`,
            test: (x) => x.c.app.fallback && x.M.fallbackLive && x.M.cacheDownFor > 5 && x.M.readErr + x.M.writeErr < 1 && x.M.readOk > 0.9 * x.M.reads },
          { text: `Switch the <b>Cache</b> back on, and watch it fill up again`, target: 'cache', ctl: 'act.start', hold: 1, unlock: ['cache:start'],
            hint: `Click the Cache and press "Switch it back on". The app servers try the cache again every few seconds, so they find it by themselves.`,
            test: (x) => x.M.cacheState === 'up' && x.M.hit > 0.3 },
        ],
        // The fix and the way back open at their own steps (unlock on a task), so the outage is seen first.
        unlock: ['cache:stop'],
        gauges: ['errors', 'memory', 'dbwork'],
        // The worst of the outage, and the database's work once it carried every lookup alone.
        remember: (R, x) => {
          if (!x.M.on || !(x.M.cacheDownFor > 0)) return;   // only while the lab reports the cache off
          const errors = x.M.readErr + x.M.writeErr;
          if (!x.c.app.fallback) R.errPeak = Math.max(R.errPeak || 0, errors);
          else if (x.M.fallbackLive && x.M.cacheDownFor > 5 && errors < 1 && x.M.readOk > 0.9 * x.M.reads) R.dbAlone = x.M.tx.db;
        },
        done: {
          learned: [
            `With no other plan, losing the cache took the whole site down, even though every link was safe in the database the whole time.`,
            `With a plan B, the app servers ask the database. That is more work for the database, but nobody sees an error. A cache should make things faster. It should never be something you can't live without.`,
            `When the cache came back, it was empty, and the database kept doing most of the work until the cache had learned the popular links again. Plan B also has a limit: it only works while the database can carry every lookup alone. Here it could.`,
          ],
          words: [['Fallback', 'What a program does when the thing it wanted is not available.'], ['Circuit breaker', 'After a few failures, stop asking the broken part for a while, instead of waiting on it every time.'], ['Cold cache', 'A cache that has just started and is still empty.']],
          say: `The cache is an optimization, not a dependency. On a cache error we fall back to the database, with a circuit breaker so we don't keep waiting on a dead cache.`,
          yours: (K, R) => (R.errPeak != null && R.dbAlone != null
            ? `With the cache off and no other plan, ${num(R.errPeak)} visitors a second got an error. After you chose to ask the database instead, nobody did, and your database answered ${num(R.dbAlone)} lookups a second on its own.`
            : `With the cache off, your app servers asked the database instead, and nobody got an error.`),
        },
        start: (K) => mk(CACHED, { client: visitors(rate.normal(K)), app: { n: 3 } }),
      },
      {
        id: 'clicks', level: 1, short: 'Count every click',
        title: 'How do you count every click without slowing anyone down?',
        intro: [
          `Your users want to know how often their link gets clicked. The simple way is to add 1 in the database on every click. But then every visitor waits while the database saves something, and saving is the slow part.`,
          `A better way: write a quick note that says "count this click", drop it in a <b>queue</b>, and send the visitor on their way. A separate <b>click counter</b> works through the notes in the background, many at a time.`,
        ],
        tasks: [
          { text: `Add the <b>Click queue</b> to the board`, target: 'tray:queue', hold: 1,
            hint: `Drag it from "Add to your design" onto the board, or just click it. The lab starts a real queue, then restarts your app servers one at a time so every click leaves a note in it.`,
            test: (x) => x.M.queueState === 'up' && x.M.queued > 0.8 * x.M.reads },
          { text: `The notes pile up, because nobody reads them yet. Add the <b>Click counter</b>`, target: 'tray:worker', hold: 2,
            hint: `It is in "Add to your design" too. It starts with a pile of notes to get through, so give it a few seconds.`,
            test: (x) => x.M.workerState === 'up' && x.M.counted > 0.8 * x.M.reads && caughtUp(x) },
          { text: `Click the <b>Click counter</b> and press <b>Switch it off</b>. Watch the clicks wait in the queue`, target: 'worker', ctl: 'act.stop', hold: 1, unlock: ['worker:stop'],
            hint: `Click the Click counter block on the board. The button is in the panel under the board. Then give the queue a few seconds to grow. It only grows while visitors are arriving, so press Send visitors if they are paused.`,
            test: (x) => x.M.on && x.M.workerDownFor > 0 && x.M.backlog > 5 * x.M.reads && x.M.readErr + x.M.writeErr < 1 },
          { text: `Switch it back on, and watch it catch up`, target: 'worker', ctl: 'act.start', hold: 1, unlock: ['worker:start'],
            hint: `Click the Click counter and press "Switch it back on". Watch "Clicks waiting to be counted".`,
            // The pile from the last step is gone: that is the counter's doing, visitors or not.
            test: (x) => x.M.workerState === 'up' && caughtUp(x) },
        ],
        // The switch opens at its own step. Open earlier, it could be pressed before the counter
        // has shown what it does, with no way back until the last step.
        adds: ['queue', 'worker'],
        gauges: ['waiting', 'counted', 'speed'],
        // How fast replies were before and with click counting, how many clicks waited while
        // the counter was off, and how long it took to get through them.
        remember: (R, x) => {
          // The outage, kept whether or not visitors are arriving: how long the lab reported
          // the counter off, the most clicks that waited, and the worst second of errors.
          if (x.M.workerDownFor > 0) {
            R.waited = Math.max(R.waited || 0, x.M.backlog);
            R.offFor = x.M.workerDownFor;
            R.offErrors = Math.max(R.offErrors || 0, x.M.readErr + x.M.writeErr);
            R.backAt = null;
          } else if (R.waited && R.caughtIn == null) {
            if (R.backAt == null) R.backAt = x.D.t;   // the lab says the counter is no longer off
            if (x.M.workerState === 'up' && caughtUp(x)) R.caughtIn = x.D.t - R.backAt;   // the queue is back to its usual length
          }
          if (!x.M.on) return;
          if (x.M.counting && x.M.counted > 0 && caughtUp(x)) R.countRate = x.M.counted;
          // The usual slowest reply, without and with a note for every click: the middle of up
          // to two minutes of readings, so one slow moment does not decide it. The restart
          // that switches the notes on is left out.
          const keep = (name, v) => { if (v != null) R[name] = (R[name] || []).concat(v).slice(-600); return middle(R[name]); };
          if (x.M.queueState === 'none') { R.speedBefore = keep('p0', x.M.p99); R.busyBefore = keep('b0', x.M.cpu); }
          else if (x.M.queueState === 'up' && !(Lab.live.state || {}).rolling) {
            if (x.M.queued > 0.8 * x.M.reads) R.noted = (R.noted || 0) + 1;
            if (R.noted > 25) { R.speedWith = keep('p1', x.M.p99); R.busyWith = keep('b1', x.M.cpu); }   // five seconds after the last restart
          } else R.noted = 0;
        },
        done: {
          learned: [
            `While the counter was off, visitors noticed nothing. Their clicks waited in the queue. When the counter came back, it worked through the pile and caught up.`,
            `It gets through a pile quickly because it does not save clicks one at a time. It takes up to 1,000 notes, adds them up, and saves the totals in one go.`,
            `The price is that the count runs a little behind the clicks: about half a second, or much longer while the counter is off. For a click count, that is fine. The same idea shows up everywhere: do the urgent part now, and put the rest in a queue for later. Sending emails, resizing photos, counting clicks.`,
          ],
          words: [['Queue', 'A waiting line for jobs that can be done a little later.'], ['Asynchronous', 'Done in the background, so the visitor does not wait for it.'], ['Batching', 'Doing many small jobs in one go, which is much cheaper than one at a time.']],
          say: `Click counting is asynchronous. The redirect only puts an event on a queue, and a worker batches the counts into the database.`,
          yours: (K, R) => {
            const same = Math.abs(R.speedWith - R.speedBefore) < 20 ? ', which no visitor can tell apart' : '';
            const speed = R.speedWith != null && R.speedBefore != null
              ? `The slowest replies took ${ms(R.speedBefore)} before you counted clicks and ${ms(R.speedWith)} with every click counted${same}. Leaving the notes kept each app server ${pct(R.busyWith)} busy, against ${pct(R.busyBefore)} before. `
              : '';
            const back = R.caughtIn == null ? '' : ` About ${R.caughtIn < 1.5 ? 'a second' : `${num(R.caughtIn)} seconds`} after it was back on, the queue was down to its usual length.`;
            return R.waited
              ? `${speed}With the counter off for ${num(R.offFor)} seconds, ${num(R.waited)} clicks waited in the queue${R.offErrors === 0 ? ', and no visitor got an error' : ''}.${back}`
              : `${speed}${R.countRate ? `The click counter added up ${num(R.countRate)} clicks a second in the background.` : ''}`;
          },
        },
        start: (K) => mk(CACHED, { client: visitors(rate.normal(K)), app: { n: 3, fallback: true } }),
      },
      {
        id: 'spam', level: 1, short: 'Stop the spam',
        title: 'What if someone floods you with fake links?',
        intro: (K) => [
          `Not every visitor is friendly. Sooner or later someone writes a small program that creates fake links as fast as it can. Maybe to cause trouble, maybe by accident.`,
          `Creating a link is the expensive kind of request: it has to be saved for good. A click only looks something up. So a flood of new links keeps your servers busy, and fills your database with junk.`,
          `The spammer here tries to create ${num(rate.spam(K))} fake links every second. All of your visitors together create about ${num(rate.normal(K) / 100)}.`,
        ],
        tasks: [
          { text: `Click the <b>Visitors</b> and start a spammer. Watch the fake links pile up`, target: 'client', ctl: 'set.flood', hold: 2, unlock: ['client.flood'],
            hint: `Click the Visitors block on the board. The choice is called "A spammer creating fake links". The spammer only runs while visitors are arriving, so press Send visitors if they are paused.`,
            // Your own spammer, saving links right now, with a pile to show for it.
            test: (x) => x.c.client.flood && x.M.flood > 0 && x.M.floodStored >= 1 && x.D.tot.junk > 8 * x.M.flood },
          // Held for fifteen seconds: the servers need several to work off what piled up
          // during the restart, and the numbers on the done card are read after that.
          { text: `Nothing stops it. Click the <b>App servers</b> and switch on <b>Limit how fast one person can create links</b>`, target: 'app', ctl: 'set.limiter', hold: 15, unlock: ['app.limiter'],
            hint: `The lab restarts your app servers one at a time with the limit switched on. While one restarts, the other two carry all the visitors and all the spam, so replies get slower for a moment before they get faster. Once every server has the limit, give it fifteen seconds to settle.`,
            // Nearly every fake link that gets an answer is refused. Measured against what
            // arrives, not what the spammer wants to send: on a busy system it sends fewer.
            test: (x) => x.M.flood > 0 && x.M.limiterLive && x.M.floodAtApp > 0.3 * x.M.flood && x.M.refusedApp > 0.9 * x.M.floodAtApp && x.M.floodStored < 5 && x.M.writeErr < 1 },
        ],
        gauges: ['junk', 'blocked', 'speed'],
        // How busy the servers were and how slow the slowest replies, in three stretches:
        // before the spam, with the spam, and with the limit on. Each is the middle of up to
        // two minutes of readings. Also how many fake links got in, before the limit and after.
        remember: (R, x) => {
          if (!x.M.on) return;
          const keep = (name, v) => { if (v != null) R[name] = (R[name] || []).concat(v).slice(-600); return middle(R[name]); };
          const rolling = !!(Lab.live.state || {}).rolling;
          const full = x.M.floodAtApp > 0.5 * x.M.flood;   // the spam has arrived in full, and gets answers
          if (!x.c.client.flood && !R.spammed) {
            // Before the spam, once the board runs as drawn: no server is restarting, or just has.
            const settled = !rolling && !(Lab.rolledAt && x.D.t - Lab.rolledAt < 10) && x.M.cacheState === 'up' && x.M.queueState === 'up';
            if (settled) { R.speed0 = keep('p0', x.M.p99); R.busy0 = keep('b0', x.M.cpu); }
          } else if (x.M.flood > 0 && !x.c.app.limiter) {
            R.spammed = true;
            if (full) { R.saved = Math.max(R.saved || 0, x.M.floodStored); R.speed1 = keep('p1', x.M.p99); R.busy1 = keep('b1', x.M.cpu); }
          } else if (x.M.flood > 0 && x.M.limiterLive && !rolling) {
            // From here on, every app server has the limit.
            if (R.limitAt == null) { R.limitAt = x.D.t; R.junkBefore = x.D.tot.junk; }
            R.limitFor = x.D.t - R.limitAt;
            // The front door's numbers run a few seconds behind, so the first five seconds can
            // still show what happened while a server was restarting. What got through with
            // the limit on, and whether a visitor's new link failed, are watched from then on.
            if (R.limitFor > 5) {
              if (R.watchAt == null) { R.watchAt = x.D.t; R.junkAt = x.D.tot.junk; R.honestErr = 0; }
              R.watchFor = x.D.t - R.watchAt;
              R.through = Math.max(0, x.D.tot.junk - R.junkAt);
              R.honestErr = Math.max(R.honestErr, x.M.writeErr);
            }
            // Eleven seconds in: what piled up during the restart is gone (that took about
            // six), and the slowest replies, which are read over three seconds and shown a
            // moment late, are about the limit alone.
            if (R.limitFor > 11 && x.M.refusedApp > 0.9 * x.M.floodAtApp && x.M.refusedApp >= 1) { R.refused = keep('r2', x.M.refusedApp); R.speed2 = keep('p2', x.M.p99); R.busy2 = keep('b2', x.M.cpu); }
          }
        },
        done: {
          learned: [
            `The limit works like a doorman. Each person may create a few links quickly, and then has to slow down. The app tells people apart by the address their requests come from. The spammer is one address, so it is turned away before anything gets saved.`,
            `The limit does not get in your visitors' way. Each of them creates a link now and then, far below it. The count for each person is kept in the cache, so all of your app servers share one count.`,
            `Two things to notice. The fake links saved before the limit was on are still in your database: cleaning up is much harder than stopping a flood at the door. And look how busy the servers still are. Saying no is quick, but it is not free: every fake request still reaches an app server, which has to check the count before it refuses. Big sites turn floods away even earlier, before they reach the servers at all.`,
          ],
          words: [['Rate limit', 'A cap on how many requests one person can make in a given time.'], ['Token bucket', 'A common way to do it: everyone gets a small bucket of tokens that refills slowly, and each request spends one.'], ['Abuse', 'Use of your system that hurts it or its users, on purpose or by accident.']],
          say: `Writes are rate limited per client with a token bucket in Redis. Every app server shares the same count, so one abusive client can't use up the system for everyone else.`,
          yours: (K, R) => {
            const was = R.busy0 != null ? [`, against ${pct(R.busy0)} before the spam`, `, against ${ms(R.speed0)}`] : ['', ''];
            const spam = R.busy1 != null
              ? `With the spammer saving up to ${num(R.saved)} fake links a second, each app server was ${pct(R.busy1)} busy${was[0]}, and the slowest replies took ${ms(R.speed1)}${was[1]}. `
              : '';
            if (R.refused == null) return `${spam}The spammer got about ${num(x100(R.junkBefore || 0))} fake links into your database.`;
            const perMinute = R.watchFor > 3 ? `, and about ${num((60 * R.through) / R.watchFor)} a minute still got through` : '';
            const honest = R.honestErr === 0 ? ` In that time, no new link from your visitors failed.` : '';
            return `${spam}It got about ${num(x100(R.junkBefore))} fake links into your database before every server had the limit. With the limit on, ${num(R.refused)} a second were turned away${perMinute}. Saying no kept each server ${pct(R.busy2)} busy, and the slowest replies took ${ms(R.speed2)}.${honest}`;
          },
        },
        start: (K) => mk(COUNTED, { client: visitors(rate.normal(K)), app: { n: 3, fallback: true } }),
      },
      {
        id: 'copy', level: 2, short: 'Keep a copy',
        title: 'What if the database dies?',
        intro: [
          `You have spare app servers, and a plan for the day the cache stops. Now look at the board again. Every link anyone ever made lives in <b>one</b> database, and there is no spare.`,
          `A part that everything else stops without is called a <b>single point of failure</b>. Let's see what your visitors get when this one dies. You can't lose anything for real: the lab kills the database's program, and its files stay safe on your disk.`,
        ],
        tasks: [
          { text: `Click the <b>Database</b> and press <b>Crash it</b>. Watch the numbers under the board`, target: 'db', ctl: 'act.kill', hold: 4,
            hint: `Click the Database block on the board. The button is in the panel under the board. The numbers show what visitors get, so visitors have to be arriving: press Send visitors if they are paused.`,
            // Five seconds in, the front door's numbers are about the outage and nothing before it.
            test: (x) => x.M.on && x.M.dbDownFor > 5 && x.M.writeOk < 1 },
          { text: `The cache still answers the links it remembers. Everything else fails. Press <b>Start it again</b>`, target: 'db', ctl: 'act.start', hold: 2,
            hint: `Click the Database and press "Start it again". Visitors have to be arriving for the lab to see that new links work again.`,
            test: (x) => x.M.on && x.D.dbState === 'up' && x.M.dbDownFor === 0 && x.M.writeOk > 0.9 * x.M.writes && x.M.readErr < 1 },
          { text: `Add the <b>Database copy</b> to the board`, target: 'tray:replica', hold: 2,
            hint: `Drag it from "Add to your design" onto the board, or just click it. The lab starts a second database, and it begins by copying everything the first one has. Then your app servers restart one at a time, so that they ask the copy first when they look a link up.`,
            test: (x) => x.M.copyState === 'up' && x.M.following },
          { text: `Crash the <b>Database</b> again, and watch the clicks this time`, target: 'db', ctl: 'act.kill', hold: 6,
            hint: `Click the Database and press "Crash it". The copy is a block of its own, and it keeps running.`,
            test: (x) => x.M.on && x.M.dbDownFor > 5 && x.M.copyState === 'up' && x.M.readErr < 1 && x.M.readOk > 0.97 * x.M.reads && x.M.writeOk < 1 },
          { text: `Every click works, but nobody can create a link. Start the <b>Database</b> again and watch the counter catch up`, target: 'db', ctl: 'act.start', hold: 3,
            hint: `Click the Database and press "Start it again". The clicks made while it was down are waiting in the click queue.`,
            test: (x) => x.M.on && x.D.dbState === 'up' && x.M.dbDownFor === 0 && x.M.following && x.M.writeOk > 0.9 * x.M.writes && x.M.workerState === 'up' && caughtUp(x) },
        ],
        adds: ['replica'], unlock: ['db:kill'],
        gauges: ['clickfail', 'newfail', 'waiting'],
        // The two outages side by side: how many clicks got an error, what share of all clicks
        // that was, and how many new links failed. Then the clicks that waited, and how long
        // the counter took to get through them. Each rate is the middle of its readings.
        remember: (R, x) => {
          const keep = (name, v) => { if (v != null) R[name] = (R[name] || []).concat(v).slice(-600); return middle(R[name]); };
          const down = x.M.dbDownFor > 5;   // by now the front door's numbers are about the outage alone
          if (x.M.on && down && x.M.copyState === 'none') {
            R.aloneErr = keep('e0', x.M.readErr);
            R.aloneShare = keep('s0', 100 * share(x.M.readErr, x.M.readOk + x.M.readErr));   // of the clicks that got any reply
          } else if (x.M.on && down && x.M.copyState === 'up') {
            R.copyErr = Math.max(R.copyErr || 0, x.M.readErr);
            R.copyReads = keep('c1', x.M.tx.replica);
            R.newErr = keep('w1', x.M.writeErr);
          }
          // The clicks that waited, with the copy on the board, and the catching up after.
          if (x.M.copyState === 'up' && x.M.dbDownFor > 0) {
            R.waited = Math.max(R.waited || 0, x.M.backlog);
            R.backAt = null; R.caughtIn = null;
          } else if (R.waited && R.caughtIn == null && x.M.copyState === 'up') {
            if (R.backAt == null) R.backAt = x.D.t;
            if (x.D.dbState === 'up' && x.M.workerState === 'up' && caughtUp(x)) R.caughtIn = x.D.t - R.backAt;
          }
        },
        done: {
          learned: [
            `Without the copy, the cache saved most of your clicks: it answered every link it remembered. The rest got an error, and so did every new link. But a cache forgets. Here it keeps a link for an hour, so the longer the database stays down, the more clicks fail.`,
            `The copy follows the database: every change is sent on to it, a moment after it happens. That is <b>replication</b>. So when the database died, the copy had the links too, your app servers asked it instead, and clicks kept working. "A moment after" has a price: a link saved in the very last instant before a crash may not have reached the copy. And a real team keeps the copy on another computer, so that one dead disk does not lose the links. Here both are on your one disk.`,
            `But the copy only copies. It answers lookups and saves nothing new of its own, so that the two can never disagree about what was saved. While the database was down, nobody could create a link. Someone has to put the copy in charge and tell the app servers. Doing that by hand at 3 a.m. is no fun, and it is the next mission.`,
            `The click counts were never in danger. They waited in the queue you built two missions ago, and the counter caught up when the database was back.`,
          ],
          words: [['Replication', 'Sending every change from one database on to another, so the second has a copy, a moment behind.'], ['Primary and standby', 'The primary is the database in charge: it takes every change. A standby follows it, and can answer lookups.'], ['Single point of failure', 'One part that everything else stops without.']],
          say: `The database is a single point of failure, so I'd add a standby that replicates from the primary. Reads survive losing the primary. Writes need a failover to the standby, and I'd want that automated.`,
          yours: (K, R) => {
            const alone = R.aloneErr != null
              ? `With no copy, about ${num(R.aloneErr)} clicks a second got an error, ${R.aloneShare < 1 ? 'under 1%' : pct(R.aloneShare)} of all clicks: the links the cache did not remember. No new link could be saved. `
              : '';
            if (R.copyErr == null) return `${alone}Then you added a copy of the database.`;
            const clicks = R.copyErr < 1 ? `no click got an error` : `up to ${num(R.copyErr)} clicks a second still got an error`;
            const reads = R.copyReads >= 1 ? `: the copy answered ${num(R.copyReads)} lookups a second on its own` : '';
            const back = R.caughtIn == null ? '' : ` About ${R.caughtIn < 1.5 ? 'a second' : `${num(R.caughtIn)} seconds`} after the database was back, the queue was down to its usual length.`;
            return `${alone}With the copy, ${clicks}${reads}. New links still failed, ${num(R.newErr)} a second, because nothing put the copy in charge. ${num(x100(R.waited || 0))} clicks waited in the queue.${back}`;
          },
        },
        start: (K) => mk(COUNTED, { client: visitors(rate.normal(K)), app: { n: 3, fallback: true, limiter: true } }),
      },
      {
        id: 'failover', level: 2, short: 'Switch by itself',
        title: 'It is 3 a.m. Who switches to the copy?',
        intro: [
          `Last time the copy kept the clicks working. But nobody could create a link until you started the database again, and you were sitting right there. Databases prefer to die at 3 a.m.`,
          `So teams hand the job to a program. A <b>watchdog</b> asks the database a small question every second. When the answers stop, it puts the copy in charge by itself. Engineers call that a <b>failover</b>.`,
          `It has to be careful. A database that does not answer may be only slow, not dead. If it woke up after the switch, there would be two databases in charge, each saving links the other never sees. So before it switches, the watchdog makes sure the old one is really off.`,
        ],
        tasks: [
          { text: `Add the <b>Watchdog</b> to the board`, target: 'tray:watcher', hold: 2,
            hint: `Drag it from "Add to your design" onto the board, or just click it. It is a small program in a container of its own, and it starts in a second or two. Your app servers do not restart: they already know both databases.`,
            test: (x) => x.M.watching && x.M.watchTarget === 'db' && x.M.copyState === 'up' && x.M.following },
          { text: `Click the <b>Database</b> and press <b>Crash it</b>. Then hands off. Fix nothing, and watch <b>New links failing</b>`, target: 'db', ctl: 'act.kill', hold: 2,
            hint: `Click the Database block on the board. The button is in the panel under the board. Then wait: the watchdog asks three times, a second apart, before it steps in. The numbers under the board run a few seconds behind. If you started the database again before the watchdog stepped in, crash it once more and leave it. Visitors have to be arriving, so press Send visitors if they are paused.`,
            // The copy says itself that it is in charge, which only the watchdog can bring about, and
            // the front door sees new links saved again. A learner who has already started the old
            // database again is not held up here: the next step ticks right after.
            test: (x) => x.M.on && x.D.primary === 'replica' && x.M.writeOk > 0.9 * x.M.writes && x.M.writeErr < 1 && x.M.readErr < 1 },
          { text: `New links are saved again, and you did nothing. The old database is still down. Press <b>Start it again</b>, and see what it comes back as`, target: 'db', ctl: 'act.start', hold: 3,
            hint: `Click the Database and press "Start it again". It takes a few seconds: it first has to undo anything it saved that the copy never got.`,
            test: (x) => x.M.on && x.M.dbFollows && x.M.following && x.M.writeOk > 0.9 * x.M.writes && x.M.readErr < 1 },
        ],
        adds: ['watcher'], unlock: ['db:kill'],
        gauges: ['nolead', 'newfail', 'clickfail'],
        // The outage, in the watchdog's own times, and what visitors lost in it: the failing
        // rates added up over time, from the crash until six seconds after the copy took
        // over. (A rate is an average over three seconds, read a moment late. So its sum
        // over time is the number of requests that failed, once those six seconds have
        // let the last of them be counted.)
        remember: (R, x) => {
          // The database started again before the watchdog switched: that outage does not count.
          if (R.from != null && R.until == null && x.M.dbDownFor === 0 && x.D.primary === 'db') { R.from = null; R.lost = 0; R.clicks = 0; }
          if (x.M.dbDownFor > 0 && R.from == null) R.from = x.D.t;
          if (R.from == null) { R.at = x.D.t; return; }
          if (x.D.primary === 'replica' && R.until == null) R.until = x.D.t + 6;
          // At most a second at a time: this is not called while the visitors are paused.
          const dt = R.until != null && x.D.t > R.until ? 0 : Math.min(1, Math.max(0, x.D.t - (R.at || x.D.t)));
          R.at = x.D.t;
          R.lost = (R.lost || 0) + x.M.writeErr * dt;
          R.clicks = (R.clicks || 0) + x.M.readErr * dt;
          const f = x.M.failover;
          if (f && f.died && f.promoted > R.from - 10) { R.gap = f.promoted - f.died; R.sure = f.noticed - f.died; R.took = f.promoted - f.noticed; R.most = Math.round(+x.M.mostMisses) || 3; }
          if (x.M.dbFollows && x.M.following) R.back = true;
        },
        done: {
          learned: [
            `Nobody had to wake up. The watchdog noticed, switched, and new links were saved again a few seconds later. With a person in the loop, that outage lasts as long as it takes to find one.`,
            `Most of those seconds were spent waiting on purpose. The watchdog asks three times before it acts, so that a database that was only slow for a moment is not thrown out. Fewer checks would switch faster, and would also switch when nothing was wrong. Every failover has this trade-off.`,
            `Before the switch, the watchdog made sure the old database was off. That is <b>fencing</b>. Without it, a slow database could wake up and keep saving links next to the new one: two databases in charge, called <b>split brain</b>. It is also why the old database came back as the copy. It read a small record that says who is in charge, saw it was not the one, undid anything only it had, and followed.`,
            `Your app servers needed no restart. They know both addresses, and each new connection asks: are you the one in charge? Two honest limits, though. A link saved in the last instant before the crash may never have reached the copy, and is gone. And the watchdog is now a single point of failure itself. Real systems run three of them, and two have to agree before anything is switched.`,
          ],
          words: [['Failover', 'Putting a standby in charge when the primary fails. Automatic when a program does it.'], ['Fencing', 'Making sure the old primary is really off before another one takes over.'], ['Split brain', 'Two databases that both act as the one in charge, each saving things the other never sees.']],
          say: `Failover is automatic. A monitor promotes the standby after a few missed health checks, and it fences the old primary first, so we can't get split brain. I'd expect a few seconds of failed writes, and the clients find the new primary by themselves.`,
          yours: (K, R) => {
            if (R.gap == null) return `The watchdog put the copy in charge after the database crashed.`;
            const lost = `Over that outage about ${num(R.lost || 0)} new link${Math.round(R.lost || 0) === 1 ? '' : 's'} failed, and ${R.clicks < 1 ? 'no click got an error' : `about ${num(R.clicks)} clicks got an error`}.`;
            const back = R.back ? ` When you started the old database again, it came back as the copy.` : '';
            return `After the crash, nobody was in charge for ${secs(R.gap)}. The watchdog spent ${secs(R.sure)} of that making sure: ${R.most} checks, a second apart, with no answer. Then it switched in ${secs(R.took)}. ${lost} You touched nothing.${back}`;
          },
        },
        start: (K) => mk(COPIED, { client: visitors(rate.normal(K)), app: { n: 3, fallback: true, limiter: true } }),
      },
      {
        id: 'shards', level: 2, short: 'Split the data',
        title: "What if one database isn't big enough?",
        intro: [
          `A crash now costs you a few seconds. But every link still lives in one database, and links only pile up. One day they will not fit on its disk, or new links will arrive faster than one database can save them. A copy is no help with that: a copy holds everything too, and saves everything too.`,
          `The way out is to split the links over several smaller databases, called <b>shards</b>. Each link lives on exactly one of them. The app works out which one from the link's code with a little arithmetic, so it never has to ask around.`,
          `Your 100,000 links fit in one database with room to spare, so nothing here is forcing you. This mission is about what the split does, and what it costs. To go easy on your computer, the lab gives the shards no copies. So the <b>Database copy</b> and the <b>Watchdog</b> rest while the links are on shards. A real system gives every shard its own copy and its own watchdog.`,
        ],
        tasks: [
          { text: `Click the <b>Database</b> and choose <b>3 smaller ones (shards)</b>`, target: 'db', ctl: 'set.shards', hold: 3,
            hint: `Click the Database block on the board. The choice is in the panel under the board. Then wait about twenty seconds. The lab starts three small databases, copies every link to the shard that its code picks, and restarts your app servers one at a time to look there. Visitors have to be arriving, so press Send visitors if they are paused.`,
            test: (x) => x.M.on && x.M.shardState === 'up' && x.M.writeOk > 0.9 * x.M.writes && x.M.readErr < 1 },
          { text: `Now press <b>Switch one shard off</b>, and watch <b>New links failing</b>. Every one, like when the database crashed?`, target: 'db', ctl: 'act.shardoff', hold: 2, unlock: ['db:shardoff'],
            hint: `Click the Database and press "Switch one shard off". The numbers under the board run a few seconds behind. If your database is crashed from before, the shards cannot be filled: press "Start it again" first.`,
            // About a third of the new links: the ones whose code picks the shard that is off.
            test: (x) => x.M.on && x.M.shardState === 'down' && x.M.shardDownFor > 4 && x.M.writeErr > 0.15 * x.M.writes && x.M.writeOk > 0.3 * x.M.writes },
          { text: `About one new link in three fails, and the others are saved. Press <b>Switch it back on</b>`, target: 'db', ctl: 'act.shardon', hold: 3,
            hint: `Click the Database and press "Switch it back on". The shard starts in a second or two, and then the click counter works through the clicks that waited.`,
            test: (x) => x.M.on && x.M.shardState === 'up' && x.M.writeErr < 1 && x.M.readErr < 1 && x.M.workerState === 'up' && caughtUp(x) },
        ],
        unlock: ['db.shards'],
        gauges: ['shardwork', 'newfail', 'waiting'],
        // How evenly the work was split, then the outage of one shard: the share of new links
        // that failed, the clicks that got an error, the clicks that waited, and how long the
        // counter took to get through them. Each rate is the middle of its readings.
        remember: (R, x) => {
          const keep = (name, v) => { if (v != null) R[name] = (R[name] || []).concat(v).slice(-600); return middle(R[name]); };
          const M = x.M;
          if (M.on && M.shardState === 'up' && R.waited == null) R.per = M.tx.shards.map((v, i) => keep('t' + i, v));
          if (M.on && M.shardState === 'down' && M.shardDownFor > 4) {
            R.failed = keep('f', 100 * share(M.writeErr, M.writeErr + M.writeOk));
            R.clickErr = keep('c', M.readErr);
            R.clickShare = keep('s', 100 * share(M.readErr, M.readOk + M.readErr));
          }
          if (M.shardState === 'down') {
            R.waited = Math.max(R.waited || 0, M.backlog);
            R.backAt = null; R.caughtIn = null;
          } else if (R.waited != null && R.caughtIn == null && M.shardState === 'up') {
            if (R.backAt == null) R.backAt = x.D.t;
            if (M.workerState === 'up' && caughtUp(x)) R.caughtIn = x.D.t - R.backAt;
          }
        },
        done: {
          learned: [
            `Each link now lives on exactly one shard. The app turns the link's code into a number, a <b>hash</b>, and the number picks the shard. The value you split by is the <b>shard key</b>. Here it is the code, which is what every click arrives with, so one click asks one shard. And because a hash scatters the codes, each shard got about a third of the links and a third of the work.`,
            `With one shard off, about a third of the new links failed, and the rest were saved. When your one database crashed, every new link failed. How much breaks when one part fails is the <b>blast radius</b>, and sharding made it smaller. The other side of that: there are three databases that can fail now instead of one, so something is broken more often. That is why each shard needs its own copy.`,
            `The split had costs. Codes used to count up, and counting up needs one counter that everyone shares, the very thing you just split. So the codes are random now. A question about all the links, like "which ten were clicked the most?", has to ask every shard and put the answers together. And your click counter stopped while one shard was off, for every link: it counts the clicks in order and will not skip the ones for the missing shard. Waiting or skipping is a choice, and each has a price.`,
            `One more for later. With three shards full, you will want a fourth, and then links have to move. The simple way to pick a shard, the remainder after dividing by the number of shards, would move most of them. Your app uses <b>consistent hashing</b> instead, where a new shard takes only its own share. Because of all this, teams shard late: first a bigger machine, a cache, and copies that answer lookups.`,
          ],
          words: [['Shard', 'One of several databases that each hold a part of the data.'], ['Shard key', 'The value that decides which shard a row lives on. Here, the link\'s code.'], ['Blast radius', 'How much stops working when one part fails.']],
          say: `When one database can't hold the data or the writes, I'd shard by the short code, with consistent hashing so adding a shard moves only a small share of the links. Each shard gets its own replica and failover. The price is that queries across shards get harder and ids can't come from one counter, so I'd shard late.`,
          yours: (K, R) => {
            const per = R.per && R.per.length === 3 && R.per.every((v) => v != null)
              ? `Each shard did about a third of the work: ${R.per.map((v) => num(v)).join(', ').replace(/, ([^,]*)$/, ' and $1')} lookups and saves a second. `
              : '';
            if (R.failed == null) return `${per}You split the links over three shards.`;
            const clicks = R.clickErr < 1 ? 'No click got an error' : `About ${num(R.clickErr)} click${Math.round(R.clickErr) === 1 ? '' : 's'} a second got an error, ${R.clickShare < 1 ? 'under 1%' : pct(R.clickShare)} of all clicks: the cache still remembered most of that shard's links`;
            const back = R.caughtIn == null ? '' : ` About ${R.caughtIn < 1.5 ? 'a second' : `${num(R.caughtIn)} seconds`} after the shard was back, the queue was down to its usual length.`;
            return `${per}With one shard off, ${pct(R.failed)} of the new links failed and the others were saved. ${clicks}. ${num(x100(R.waited || 0))} clicks waited in the queue.${back}`;
          },
        },
        start: (K) => mk(COPIED.concat('watcher'), { client: visitors(rate.normal(K)), app: { n: 3, fallback: true, limiter: true } }),
      },
      {
        id: 'peak', level: 2, short: 'The big day',
        title: 'Can it survive the big day?',
        intro: (K) => [
          `It is a quiet morning. ${num(rate.quiet(K))} visitors a second, and your three servers have little to do. Then a famous account shares one of your links. In a moment there will be <b>three times</b> as many visitors, more than on your busiest day so far.`,
          `You are back to one database, with its copy and its watchdog. Your links fit in it with room to spare, so the shards can wait.`,
          `Big days are when things break. Every part works harder, and a crash that nobody would notice on a quiet morning now lands on servers that are already busy. So this time, plan for the crash <b>before</b> it happens. Then cause it, and see if your plan holds.`,
        ],
        tasks: [
          { text: (K) => `Drag the <b>Visitors</b> slider up to ${num(rate.rush(K))} a second, and watch how busy each server gets`, target: 'rate', hold: 6,
            hint: `The slider is above the board. You can also click it and use the arrow keys.`,
            // The slider on this page too, not only what the lab runs: a board from before this
            // mission may still be sending more, for the moment it takes the lab to change over.
            test: (x) => x.M.on && x.c.client.reads >= rate.rush(Lab.K) && x.M.reads >= rate.rush(Lab.K) && x.M.readOk > 0 },
          { text: `Your servers may still keep up. But could they lose one now? Click the <b>App servers</b> and add servers until <b>With one server down</b> is under 90%`, target: 'app', ctl: 'set.n', hold: 4,
            hint: (K) => `Press + next to "How many servers". Each new server takes a few seconds to start. The number under the board is a small sum: 4 servers that are each 60% busy would be 3 servers that are each 80% busy. If a server is crashed already, press "Start them again" first: the plan is for a crash that has not happened yet. If you raised the visitors past ${num(rate.rush(K))}, bring them back down. Your computer has to play the visitors too, and it has a limit of its own.`,
            // Every server running: the crash in the next step then tests this plan.
            test: (x) => x.M.on && x.M.reads >= 0.95 * rate.rush(Lab.K) && !dead(x) && x.M.usable === x.c.app.n && oneDown(x) != null && oneDown(x) < 90 && fast(x) },
          { text: `Now test your plan. Press <b>Crash one server</b>, in the middle of the rush. Do replies stay fast?`, target: 'app', ctl: 'act.kill', hold: 4,
            hint: `Click the App servers. The button is in the panel under the board. If the slowest replies go over 100 ms, the servers that are left are too busy: add one more.`,
            test: (x) => x.M.on && dead(x) && x.M.viaLb && x.M.reads >= 0.95 * rate.rush(Lab.K) && fast(x) && x.M.readErr + x.M.writeErr < 1 },
          { text: `One more, at the worst time. The rush is still on and you are a server down. Click the <b>Database</b> and press <b>Crash it</b>. Then hands off`, target: 'db', ctl: 'act.kill', hold: 3,
            hint: `Click the Database block on the board and press "Crash it". Then wait: the watchdog asks three times, a second apart, before it puts the copy in charge. The numbers under the board run a few seconds behind. If you started the database again before the watchdog stepped in, crash it once more and leave it. One app server has to be crashed still: if you started it again, crash one more.`,
            // As in mission 10: the copy says itself that it is in charge, and the front door
            // sees new links saved again. Here the rush is still on, a server is still down,
            // and replies are fast.
            test: (x) => x.M.on && dead(x) && x.M.viaLb && x.M.reads >= 0.95 * rate.rush(Lab.K) && x.D.primary === 'replica' && x.M.writeOk > 0.9 * x.M.writes && x.M.writeErr < 1 && x.M.readErr < 1 && fast(x) },
        ],
        gauges: ['spare', 'speed', 'errors'],
        // The morning and the rush on the three servers the mission starts with, the plan
        // (how many servers, how busy, just before one crashed), what the server crash cost
        // in the eight seconds after it, and the database's outage as in mission 10. Failing
        // rates are added up over time: a rate is an average over three seconds, so its sum
        // is a count of requests.
        remember: (R, x) => {
          const M = x.M, t = x.D.t, top = rate.rush(Lab.K);
          // Time since the last look, for the sums. At most a second: this is not called
          // while the visitors are paused, and a pause is not time that requests failed in.
          const dt = Math.min(1, Math.max(0, t - (R.at || t)));
          R.at = t;
          if (!M.on) return;
          // "At the rush" for the sentences that name it: not far past it either.
          const full = M.reads >= 0.95 * top, near = full && M.reads <= 1.1 * top, down = dead(x);
          // Three servers carrying everyone. A fourth that is still starting does not count yet.
          const three = x.c.app.n >= 3 && M.usable === 3;
          // The last two seconds of the morning: at the start, the servers are still warming up.
          if (!R.rushed && three && M.reads <= 1.1 * rate.quiet(Lab.K) && M.readOk > 0) { R.q = (R.q || []).concat(M.cpu).slice(-10); R.calm = middle(R.q); }
          if (full) R.rushed = true;
          // Servers started again with the database still up: the next crash is the one that counts.
          if (!down && R.crashAt != null && R.from == null) { R.crashAt = null; R.crashErr = 0; R.crashWorst = null; R.plan = null; }
          if (near && !down && R.from == null) {
            // The highest reading, not the last. The number is an average over a few seconds,
            // so it is still climbing when a quick player adds the fourth server.
            if (three) R.hot = Math.max(R.hot || 0, M.cpu);
            if (M.usable >= 2 && M.usable === x.c.app.n) {
              if (!R.plan || R.plan.n !== M.usable) R.plan = { n: M.usable, busy: [] };
              R.plan.busy = R.plan.busy.concat(M.cpu).slice(-25);
            }
          }
          if (full && down && R.crashAt == null && R.from == null) R.crashAt = t;
          if (R.crashAt != null && t <= R.crashAt + 8 && R.from == null) {
            R.crashErr = (R.crashErr || 0) + (M.readErr + M.writeErr) * dt;
            if (M.p99 != null) R.crashWorst = Math.max(R.crashWorst || 0, M.p99);
          }
          // The database started again before the watchdog switched: that outage does not count.
          if (R.from != null && R.until == null && M.dbDownFor === 0 && x.D.primary === 'db') { R.from = null; R.lost = 0; R.clicks = 0; R.gap = null; }
          if (M.dbDownFor > 0 && R.from == null) R.from = t;
          if (R.from == null) return;
          if (x.D.primary === 'replica' && R.until == null) R.until = t + 6;
          if (R.until == null || t <= R.until) {
            R.lost = (R.lost || 0) + M.writeErr * dt;
            R.clicks = (R.clicks || 0) + M.readErr * dt;
          }
          const f = M.failover;
          if (f && f.died && f.promoted > R.from - 10) R.gap = f.promoted - f.died;
        },
        done: {
          title: 'You built a link shortener!',
          learned: [
            `This time you planned before anything broke. You looked at how busy the servers were at the busiest moment, and added servers until the ones left could carry everyone with one down. That is <b>capacity planning</b>: you size a system for its peak plus a failure, not for an ordinary day. The room you leave is called <b>headroom</b>.`,
            `Then two things failed at the worst time, and visitors hardly noticed. That was not luck. Every part of your design now has an answer to "what if this breaks?". A server crashes: the load balancer sends its visitors to the others, and there is a spare. The cache stops: the servers ask the database. The click counter stops: the clicks wait in the queue. The database dies: the watchdog puts the copy in charge.`,
            `Look at the board. You did not start with this drawing, and nobody should. Each block is there because you asked a question, measured the answer, and paid a price you can name: the cache can be out of date, the clicks are counted a moment late, the copy runs a little behind. A design interview goes the same way. Start with the smallest thing that works, find where it breaks, fix that, and say what the fix costs.`,
            `One honest limit. This rush was sized to your computer, which has to play the visitors and every block at once. Real rushes are far bigger, and real systems add servers by themselves when traffic climbs. That takes minutes, though, so the spare has to be running before the rush, as yours was.`,
          ],
          words: [['Peak load', 'The most traffic a system has to handle, as opposed to its average.'], ['Capacity planning', 'Working out how much of everything you need at the peak, with room for a failure.'], ['Headroom', 'The room a part has left before it is full.']],
          say: `I'd size for peak traffic with one server down, not for the average day. At peak this design holds through an app server crash and a database failover, because every tier has a spare and the switch needs no person.`,
          yours: (K, R) => {
            const top = num(rate.rush(K));
            const alone = R.hot == null ? null : 1.5 * R.hot;
            const morning = (R.calm == null ? '' : `On the quiet morning your three servers were ${pct(R.calm)} busy each. `)
              + (alone == null ? `You took the visitors to ${top} a second. `
                : `At ${top} visitors a second ${R.calm == null ? 'your three servers' : 'they'} were ${pct(R.hot)} busy, so with one down the other two would each have had to be ${pct(alone)} busy${Math.round(alone) >= 100 ? ', which no server can be' : ''}. `);
            const plan = R.plan && R.crashAt != null ? `You ran ${R.plan.n} servers at ${pct(middle(R.plan.busy))} each. ` : '';
            const failed = R.crashErr || 0;
            const crash = R.crashAt == null ? ''
              : `When one crashed, ${failed < 1 ? 'no visitor got an error' : `${num(failed)} request${Math.round(failed) === 1 ? '' : 's'} failed`}${R.crashWorst == null ? '' : `, and the slowest replies ${R.crashWorst < 100 ? `stayed at ${ms(R.crashWorst)} or less` : `went up to ${ms(R.crashWorst)} for a moment`}`}. `;
            const lost = `about ${num(R.lost || 0)} new link${Math.round(R.lost || 0) === 1 ? '' : 's'} failed and ${!(R.clicks >= 1) ? 'no click got an error' : `about ${num(R.clicks)} click${Math.round(R.clicks) === 1 ? '' : 's'} got an error`}`;
            const db = R.gap == null ? `When the database crashed in the rush, the watchdog put the copy in charge.`
              : `When the database crashed in the rush, nobody was in charge for ${secs(R.gap)}. The watchdog switched by itself: ${lost}.`;
            return morning + plan + crash + db;
          },
        },
        start: (K) => mk(COPIED.concat('watcher'), { client: visitors(rate.quiet(K)), app: { n: 3, fallback: true, limiter: true } }),
      },
    ],

    free: {
      intro: 'Every block and choice from the missions is here. Build what you like and see how it holds up.',
      promises: [
        { text: 'Replies are fast', test: (x) => (!x.M.on ? 'idle' : x.M.p99 != null && x.M.p99 < 100 ? 'ok' : 'bad') },
        { text: 'Nobody gets an error', test: (x) => (!x.M.on ? 'idle' : x.M.readErr + x.M.writeErr < 0.5 ? 'ok' : 'bad') },
        { text: 'Everyone gets an answer', test: (x) => (!x.M.on ? 'idle' : x.M.waiting < 0.02 * x.M.reads ? 'ok' : 'bad') },
        { text: 'Losing a server would hurt nobody', test: (x) => (!x.M.on ? 'idle' : x.M.viaLb && x.M.usable >= 2 && (x.M.cpu * x.M.usable) / (x.M.usable - 1) < 90 ? 'ok' : 'bad') },
      ],
      ideas: [
        ['Two servers, pushed', 'Give the load balancer two servers and raise the visitors until the slowest replies pass 100 ms. Is it twice what one server could do?'],
        ['A crash with no load balancer', 'Take the load balancer off the board, then crash a server. Who notices?'],
        ['Too many servers', 'Add six servers. Do replies keep getting faster? Watch how busy each server is.'],
        ['A cache and one server', 'Take the load balancer off the board and add the cache. Does one server handle more visitors with a cache than without?'],
        ['Clicks at full speed', 'Add the click queue and the click counter, then raise the visitors as far as they go. Does the counter keep up? Watch the clicks waiting.'],
        ['A flood and more servers', 'Start a spammer on the Visitors block, with no limit. Then add app servers. How many does it take before your visitors stop noticing the spam? And what is still wrong then?'],
        ['Lose the cache during a flood', 'Add the cache, switch on the limit on the app servers, and start a spammer. Then switch the cache off. The limit keeps its counts there. What happens to the spam?'],
        ['Lose the database with no cache', 'Take the cache off the board, add the database copy, and crash the database. Who answers the clicks now? Then try it with no copy either.'],
        ['A watchdog with nothing to switch to', 'Add the watchdog, take the database copy off the board, and crash the database. What can the watchdog do now?'],
        ['A shard and no cache', 'Take the cache off the board, choose 3 shards on the Database, and switch one shard off. How many clicks fail now? Compare it with the cache on the board.'],
        ['A rush with no spare', 'Raise the visitors until "How busy each server is" is near 80%, then crash a server. What do the visitors see? Then add servers until a crash goes unnoticed.'],
        ['Lose the cache at a busy time', 'Add the cache, choose "Ask the database instead" on the app servers, and raise the visitors. Then switch the cache off. Can the database carry it alone?'],
      ],
      presets: [
        ['The smallest design', () => mk(FIRST, { client: visitors(rate.limit(Lab.K)) }, { at: SPREAD })],
        ['A load balancer and three servers', () => mk(SCALED, { client: visitors(rate.scale(Lab.K)), app: { n: 3 } })],
        ['Three servers and a cache', () => mk(CACHED, { client: visitors(rate.normal(Lab.K)), app: { n: 3 } })],
        ['A cache and click counting', () => mk(COUNTED, { client: visitors(rate.normal(Lab.K)), app: { n: 3, fallback: true } })],
        ['A database and its copy', () => mk(COPIED, { client: visitors(rate.normal(Lab.K)), app: { n: 3, fallback: true, limiter: true } })],
        ['A copy, and a watchdog to switch to it', () => mk(COPIED.concat('watcher'), { client: visitors(rate.normal(Lab.K)), app: { n: 3, fallback: true, limiter: true } })],
        ['The links on three shards', () => mk(COUNTED, { client: visitors(rate.normal(Lab.K)), app: { n: 3, fallback: true, limiter: true }, db: { shards: 3 } })],
        ['The big day, on five servers', () => mk(COPIED.concat('watcher'), { client: visitors(rate.rush(Lab.K)), app: { n: 5, fallback: true, limiter: true } })],
        ['A spammer, held back by a limit', () => mk(COUNTED, { client: { reads: rate.normal(Lab.K), flood: 1 }, app: { n: 3, fallback: true, limiter: true } })],
      ],
    },
  };
})();
