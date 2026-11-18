const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, net, safeStorage, screen, shell } = require('electron');
const {
  SUBREDDIT_NAME,
  BOARD_NAME,
  fetchBoard,
  rankThreads,
  mix,
  MAX_AGE_MS,
  setFetch,
  REQUEST_TIMEOUT_MS,
  parseYoutubeRef,
  resolveYoutubeChannel,
  fetchYoutube,
  GEO,
  fetchGoogleTrends,
  fetchBlueskyTrends,
  xWoeid,
  xLabel,
  fetchXTrends,
  fetchMastodonLinks,
  fetchHackerNews,
  OUTLET_GROUPS,
  OUTLETS,
  parseOutletRef,
  resolveOutlet,
  fetchOutlet,
} = require('./feeds');
const { previewRequests, fetchPreviewPart, previewView, viewLinks } = require('./preview');
const THEMES = require('./themes');
const { watchGames } = require('./gamewatch');
const { readRedditTop } = require('./reddit');

const BAND_H = 32;
// Each Reddit read loads Reddit's page in a hidden window (about 0.6 s of CPU, measured 18 Nov 2026),
// and the top of the day moves slowly, so reads are 2 min apart: the all-subreddit list every 4 min.
const REDDIT_GAP_MS = 2 * 60_000;
const CHAN_EVERY_MS = 3 * 60_000;
const CHAN_GAP_MS = 1_100; // 4chan API rule: no more than one request per second
// Google Trends and Bluesky publish new topics every few minutes; 10 min keeps them current.
const TRENDS_EVERY_MS = 10 * 60_000;
// X bills $0.010 per trends request (docs.x.com pricing, 10 Nov 2026), so its list is bought every
// 30 min rather than every 10: 2¢ for each hour the ticker runs.
const X_EVERY_MS = 30 * 60_000;
// Channel feeds only change when a video is posted; news channels post a few times an hour at most.
const YOUTUBE_EVERY_MS = 10 * 60_000;
const YOUTUBE_GAP_MS = 1_000;
// HN's front page reorders continuously as votes come in; one refresh is 1 + perSource small requests.
const HN_EVERY_MS = 5 * 60_000;
// The busiest checked feeds (BBC, NYT, ABC, the Guardian) post a new headline every few minutes.
const OUTLETS_EVERY_MS = 10 * 60_000;
// Roll speeds are far below crawl speeds: wrapped multi-line headlines need reading time.
// holdMs is how long each headline sits in a one-row roll before the next moves up.
// Each step is about 1.6× the one before; super fast is for skimming tags, not reading every headline.
const SPEEDS = {
  slow: { label: 'Slow', crawlPxS: 45, rollPxS: 12, holdMs: 6000 },
  normal: { label: 'Normal', crawlPxS: 70, rollPxS: 20, holdMs: 4000 },
  fast: { label: 'Fast', crawlPxS: 110, rollPxS: 32, holdMs: 2500 },
  superfast: { label: 'Super fast', crawlPxS: 175, rollPxS: 50, holdMs: 1600 },
};
const STEP_PX_S = 90; // one-row roll: a 32 px row moves into place in about a third of a second

// 'full' spans the work area on that axis. docks: edges it can attach to; none means it floats and is dragged.
const FORM_FACTORS = {
  band: { label: 'Band across the screen', w: 'full', h: BAND_H, docks: ['bottom', 'top'], oneRow: true },
  mini: { label: 'Mini bar', w: 640, h: BAND_H, oneRow: true },
  sidebar: { label: 'Sidebar', w: 360, h: 'full', docks: ['right', 'left'], oneRow: false },
  widget: { label: 'Widget', w: 420, h: 280, oneRow: false },
};
const DOCK_LABELS = { bottom: 'Bottom of screen', top: 'Top of screen', right: 'Right edge', left: 'Left edge' };
const FLOAT_MARGIN = 16;

const DEFAULTS = {
  subreddits: ['worldnews', 'news', 'technology'],
  boards: ['news'],
  // Resolved from their @handles once; the feed URL needs the channel ID.
  youtube: [
    { handle: '@Reuters', id: 'UChqUTb7kYRX8-EiaN3XFrSQ', title: 'Reuters' },
    { handle: '@AssociatedPress', id: 'UC52X5wxOL_s5yw0dQk7NtgA', title: 'Associated Press' },
  ],
  hackerNews: true,
  // Two US and three international newsrooms. Each outlet adds perSource headlines to every pass
  // of the ticker: the defaults are 15 sources, so turning on all 34 named sites would make one
  // pass about three times as long.
  outlets: ['bbc', 'npr', 'abc', 'guardian-world', 'aljazeera'].map((key) => ({ key, ...OUTLETS[key] })),
  // X is off until you give it your own API key (see fetchXTrends). Google Trends is off because
  // US rising searches are mostly athletes' names on game days (8 of 10 on 15 Nov 2026), back to back.
  trends: { google: false, geo: 'US', bluesky: true, mastodon: true, x: false },
  xKey: null, // the Bearer Token, encrypted by safeStorage (Windows DPAPI) and base64-encoded
  perSource: 10,
  speed: 'normal',
  theme: 'newsroom',
  formFactor: 'band',
  direction: 'crawl',
  dock: { band: 'bottom', sidebar: 'right' },
  floatPos: {},
  onTop: true,
};

const argVal = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const snapPath = argVal('snap') ? path.resolve(argVal('snap')) : null;

let config;
let cache; // { reddit: {name: {items, fetchedAt}}, chan: {board: {items, threads, lastModified, fetchedAt}} }
const errors = new Map(); // source label -> message
let ticker = null;
let sourcesWin = null;
let tray = null;
let paused = false;
// While a fullscreen game is in front the ticker does no work: the crawl stops drawing and every
// fetch that comes due waits, then runs once when you leave the game. Pinframe's flips showed up as
// hitches in games; this keeps the ticker from doing the same.
let gaming = false;
const heldTicks = new Set();
function heldForGame(tick) {
  if (!gaming) return false;
  heldTicks.add(tick);
  return true;
}
function setGaming(on) {
  gaming = on;
  ticker?.webContents.send('gaming', on);
  if (on) return;
  const due = [...heldTicks];
  heldTicks.clear();
  for (const tick of due) tick();
}
let lastRedditAt = 0;
let redditTimer = null;
let chanTimer = null;
// Every headline published in the past day, by id. The renderer may only open, dismiss or preview
// one of these. Not just the latest list: a headline stays on screen after its source's next
// refresh drops it (Google Trends topics rotate within minutes, 4chan's top 10 re-ranks every 3),
// and it must still respond while you can see it.
const PUBLISHED_KEEP_MS = 24 * 3600_000;
const published = new Map(); // id -> { item, at }
const publishedItem = (id) => (typeof id === 'string' ? published.get(id)?.item ?? null : null);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Second line of defence behind the per-request timeout in feeds.js: covers the whole fetch
// including reading the body, so every refresh loop is guaranteed to reach its next schedule.
function deadline(promise, label) {
  const ms = REQUEST_TIMEOUT_MS * 2;
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: no answer in ${ms / 1000} s`)), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

const userFile = (name) => path.join(app.getPath('userData'), name);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    // A hand-edited or half-written file shouldn't stop the ticker from starting.
    console.warn(`ignoring unreadable ${file}: ${e.message}`);
    return fallback;
  }
}

function saveConfig() {
  if (snapPath) return; // a snap that tests the sources form must not save its test input as yours
  fs.writeFileSync(userFile('config.json'), JSON.stringify(config, null, 2));
}

// threads are dropped: they are only needed for 304 reuse, which needs lastModified from this run anyway.
// Every refresh loop publishes (and so saves) before scheduling its next fetch, so a throw here
// would stop that source for good. Windows refuses the write while another process has the file
// open (antivirus, a backup), and the cache is only a head start for the next launch, so a failed
// save is logged and the ticker carries on.
// Source errors only showed in the time panel's tooltip, so when Reddit sat 20 h old (15 Nov 2026)
// nothing said why. Each error is written once when it starts and once when it clears.
const ERROR_LOG_MAX_BYTES = 256 * 1024;
const loggedErrors = new Map();
function errorLog(line) {
  if (snapPath) return;
  const file = userFile('errors.log');
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > ERROR_LOG_MAX_BYTES) fs.renameSync(file, `${file}.old`);
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch (e) {
    console.error(`errors.log not written: ${e.message}`);
  }
}
function logErrors() {
  for (const [source, message] of errors) {
    if (loggedErrors.get(source) !== message) errorLog(message);
    loggedErrors.set(source, message);
  }
  for (const source of loggedErrors.keys()) {
    if (errors.has(source)) continue;
    errorLog(`${source}: ok again`);
    loggedErrors.delete(source);
  }
}

function saveCache() {
  if (snapPath) return; // snap runs write nothing of yours, so one can run beside your ticker
  const chan = {};
  for (const [b, c] of Object.entries(cache.chan)) chan[b] = { items: c.items, fetchedAt: c.fetchedAt };
  const file = userFile('cache.json');
  try {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ reddit: cache.reddit, hn: cache.hn, youtube: cache.youtube, outlets: cache.outlets, trends: cache.trends, chan }));
    fs.renameSync(`${file}.tmp`, file);
  } catch (e) {
    console.error(`[${new Date().toLocaleTimeString()}] cache not saved: ${e.message}`);
  }
}

// ---- What you've already seen. The renderer reports each headline as it comes on screen; that
// history (kept 2 days, saved across restarts) puts every headline you haven't seen ahead of every
// one you have, so new headlines cut in as soon as they're fetched and reopening doesn't replay
// the same top posts. Seen headlines only come round again once nothing unseen is left.
// Dismissed ones (right-click) never come back. Both outlast the 24 h age limit, so a headline
// can't age back into view.
const SHOWN_KEEP_MS = 48 * 3600_000;
let shown = new Map(); // id -> last time it came on screen
let shownDirty = false;
let dismissed = new Map(); // id -> when it was dismissed

function loadShown() {
  const cutoff = Date.now() - SHOWN_KEEP_MS;
  shown = new Map(Object.entries(readJson(userFile('shown.json'), {})).filter(([, t]) => t > cutoff));
  dismissed = new Map(Object.entries(readJson(userFile('dismissed.json'), {})).filter(([, t]) => t > cutoff));
}

function saveShown() {
  if (!shownDirty) return;
  const cutoff = Date.now() - SHOWN_KEEP_MS;
  for (const [id, t] of shown) if (t < cutoff) shown.delete(id);
  fs.writeFileSync(userFile('shown.json'), JSON.stringify(Object.fromEntries(shown)));
  shownDirty = false;
}

// Dismissing is rare and deliberate, so it's written straight away (snap runs write nothing).
function dismiss(id) {
  dismissed.set(id, Date.now());
  if (!snapPath) {
    const cutoff = Date.now() - SHOWN_KEEP_MS;
    for (const [k, t] of dismissed) if (t < cutoff) dismissed.delete(k);
    fs.writeFileSync(userFile('dismissed.json'), JSON.stringify(Object.fromEntries(dismissed)));
  }
  if (preview?.item.id === id) closePreview();
  published.delete(id);
  ticker?.webContents.send('dismiss', id);
  publish();
}

// One source's list split in two, each in the source's own rank order except that seen ones go
// longest-ago first. `unseen` (the marker) is only set for sources you've watched before, so a
// first launch or a newly added source doesn't mark everything.
function splitBySeen(items) {
  const watched = items.some((it) => shown.has(it.id));
  const fresh = [];
  const seen = [];
  for (const it of items) {
    if (shown.has(it.id)) seen.push(it);
    else fresh.push({ ...it, unseen: watched });
  }
  seen.sort((a, b) => shown.get(a.id) - shown.get(b.id));
  return { fresh, seen };
}

// A source counts as stale when its newest successful fetch is older than this. Every source is
// scheduled far more often (Reddit about every 2½ min, the rest every 3–10 min).
const STALE_AFTER_MS = 30 * 60_000;

function staleSources() {
  const now = Date.now();
  const groups = [];
  if (config.subreddits.length) {
    groups.push({ label: 'Reddit', at: Math.max(0, ...config.subreddits.map((s) => cache.reddit[s]?.fetchedAt ?? 0)) });
  }
  if (config.hackerNews) groups.push({ label: 'Hacker News', at: cache.hn?.fetchedAt ?? 0 });
  for (const c of config.youtube) groups.push({ label: c.title, at: cache.youtube[c.id]?.fetchedAt ?? 0 });
  for (const o of config.outlets) groups.push({ label: o.title, at: cache.outlets[o.url]?.fetchedAt ?? 0 });
  for (const k of trendKeys()) {
    // X is only asked every 30 min, so it gets a missed refresh's slack on top before counting as stale.
    groups.push({ label: TREND_LABELS[k], at: cache.trends[k]?.fetchedAt ?? 0, after: isXKey(k) ? X_EVERY_MS * 2 : STALE_AFTER_MS });
  }
  for (const b of config.boards) groups.push({ label: `/${b}/`, at: cache.chan[b]?.fetchedAt ?? 0 });
  // Never-fetched sources are reported as "waiting", not stale.
  return groups
    .filter((g) => g.at > 0 && now - g.at > (g.after ?? STALE_AFTER_MS))
    .sort((a, b) => a.at - b.at)
    .map((g) => ({ label: g.label, ageMin: Math.round((now - g.at) / 60_000) }));
}

function publish({ restart = false } = {}) {
  const hn = config.hackerNews ? [cache.hn] : [];
  const now = Date.now();
  // A 4chan thread counts by its last reply (activeAt), not by when it was started.
  const today = (items) => items.filter((it) => {
    const at = it.activeAt ?? it.postedAt;
    return at == null || now - at <= MAX_AGE_MS;
  });
  const lists = [
    ...config.subreddits.map((s) => today(cache.reddit[s]?.items ?? [])),
    ...hn.map((c) => today(c?.items ?? [])),
    ...config.youtube.map((c) => today(cache.youtube[c.id]?.items ?? [])),
    // A most-viewed list ranks by today's readers, whatever the articles' dates.
    ...config.outlets.map((o) => {
      const items = cache.outlets[o.url]?.items ?? [];
      return o.byViews ? items : today(items);
    }),
    // Trends are what people are talking about now, whatever their articles' dates.
    ...trendKeys().map((k) => cache.trends[k]?.items ?? []),
    ...config.boards.map((b) => today(cache.chan[b]?.items ?? [])),
  ].map((l) => splitBySeen(l.filter((it) => !dismissed.has(it.id))));
  const fetched = [
    ...config.subreddits.map((s) => cache.reddit[s]?.fetchedAt ?? 0),
    ...hn.map((c) => c?.fetchedAt ?? 0),
    ...config.youtube.map((c) => cache.youtube[c.id]?.fetchedAt ?? 0),
    ...config.outlets.map((o) => cache.outlets[o.url]?.fetchedAt ?? 0),
    ...trendKeys().map((k) => cache.trends[k]?.fetchedAt ?? 0),
    ...config.boards.map((b) => cache.chan[b]?.fetchedAt ?? 0),
  ];
  const waiting = [
    ...config.subreddits.filter((s) => !cache.reddit[s]).map((s) => `r/${s}`),
    ...hn.filter((c) => !c).map(() => 'Hacker News'),
    ...config.youtube.filter((c) => !cache.youtube[c.id]).map((c) => c.title),
    ...config.outlets.filter((o) => !cache.outlets[o.url]).map((o) => o.title),
    ...trendKeys().filter((k) => !cache.trends[k]).map((k) => TREND_LABELS[k]),
    ...config.boards.filter((b) => !cache.chan[b]).map((b) => `/${b}/`),
  ];
  // Snap runs can narrow the ticker to some source kinds (--only=gtrends,bluesky) to capture them.
  const only = snapPath && argVal('only') ? new Set(argVal('only').split(',')) : null;
  const items = [...mix(lists.map((l) => l.fresh)), ...mix(lists.map((l) => l.seen))].filter((it) => !only || only.has(it.kind));
  for (const it of items) published.set(it.id, { item: it, at: now });
  for (const [id, p] of published) if (now - p.at > PUBLISHED_KEEP_MS) published.delete(id);
  const payload = {
    items,
    updatedAt: Math.max(0, ...fetched) || null,
    waiting,
    stale: staleSources(),
    restart,
    errors: [...errors].map(([source, message]) => ({ source, message })),
  };
  ticker?.webContents.send('feed', payload);
  saveCache();
  logErrors();
  if (!snapPath) {
    const t = new Date().toLocaleTimeString();
    const errs = payload.errors.map((e) => e.message).join('; ') || 'none';
    console.log(`[${t}] ${payload.items.length} headlines, waiting: ${waiting.join(' ') || 'none'}, errors: ${errs}`);
  }
  return payload;
}

// Reddit schedule: one request per REDDIT_GAP_MS, alternating between
//   combined: r/a+b+c top 100, which refreshes every subreddit at once, but busy subreddits
//             take most of the 100 slots, and
//   top-up:   one subreddit that came back short in the combined feed, fetched on its own.
// A subreddit's list is its combined posts (freshest) followed by its last top-up's posts.
const COMBINED_LIMIT = 100; // Reddit's maximum page size
let combinedNext = true;

function mergeReddit(name) {
  const c = cache.reddit[name];
  const fresh = (c.combined ?? []).slice(0, config.perSource);
  const have = new Set(fresh.map((i) => i.id));
  const rest = (c.full ?? []).filter((i) => !have.has(i.id));
  c.items = [...fresh, ...rest].slice(0, config.perSource).map((it, i) => ({ ...it, rank: i + 1 }));
  c.fetchedAt = Math.max(c.combinedAt ?? 0, c.fullAt ?? 0);
}

// The short subreddit whose own list is oldest; null when the combined feed filled every one.
function topUpTarget() {
  let pick = null;
  for (const s of config.subreddits) {
    const c = cache.reddit[s];
    if (c?.combined && c.combined.length >= config.perSource) continue;
    const at = c?.fullAt ?? 0;
    if (pick === null || at < pick.at) pick = { s, at };
  }
  return pick?.s ?? null;
}

function scheduleReddit(delayMs) {
  clearTimeout(redditTimer);
  redditTimer = setTimeout(redditTick, Math.max(0, delayMs));
}

// On 15 Nov 2026 the ticker went 20 h without a Reddit request succeeding while the same request
// worked from a fresh launch, and the cause wasn't found. If no request has even started for 15 min
// (longer than any wait Reddit's rate limit asks for), the loop has stopped: restart it and say so.
const REDDIT_STALL_MS = 15 * 60_000;
function watchReddit() {
  let lastCheck = Date.now();
  setInterval(() => {
    // A check that comes late means the PC slept; the loop's own timer fires on waking, so wait a round.
    const woke = Date.now() - lastCheck > 2 * 60_000;
    lastCheck = Date.now();
    if (woke || gaming || !config.subreddits.length || Date.now() - lastRedditAt < REDDIT_STALL_MS) return;
    errorLog(`Reddit: no request for ${Math.round((Date.now() - lastRedditAt) / 60_000)} min, restarting its loop`);
    redditTick();
  }, 60_000);
}

async function redditTick() {
  if (heldForGame(redditTick)) return;
  const subs = config.subreddits;
  if (subs.length === 0) return scheduleReddit(REDDIT_GAP_MS);
  const target = combinedNext || subs.length === 1 ? null : topUpTarget();
  combinedNext = !combinedNext;
  const errKey = target ? `r/${target}` : 'Reddit combined list';
  const wait = REDDIT_GAP_MS;
  lastRedditAt = Date.now();
  try {
    if (target) {
      const items = (await deadline(readRedditTop([target], config.perSource), `r/${target}`)).get(target);
      cache.reddit[target] = { ...cache.reddit[target], full: items, fullAt: Date.now() };
      mergeReddit(target);
    } else {
      const groups = await deadline(readRedditTop(subs, COMBINED_LIMIT), 'Reddit combined list');
      for (const s of subs) {
        cache.reddit[s] = { ...cache.reddit[s], combined: groups.get(s), combinedAt: Date.now() };
        mergeReddit(s);
      }
    }
    errors.delete(errKey);
    if (!snapPath) {
      const what = target ? `top-up r/${target}` : `combined: ${subs.map((s) => `${s} ${cache.reddit[s].combined.length}`).join(', ')}`;
      console.log(`[${new Date().toLocaleTimeString()}] reddit ${what}`);
    }
  } catch (e) {
    errors.set(errKey, e.message);
  }
  publish();
  scheduleReddit(wait);
}

// Google's feed is per country, so the cache key includes it: switching country never shows stale topics.
const TREND_LABELS = {};
function trendKeys() {
  const keys = [];
  if (config.trends.google) {
    const k = `google:${config.trends.geo}`;
    TREND_LABELS[k] = `Google Trends ${config.trends.geo}`;
    keys.push(k);
  }
  if (config.trends.bluesky) {
    TREND_LABELS.bluesky = 'Bluesky trending';
    keys.push('bluesky');
  }
  if (config.trends.mastodon) {
    TREND_LABELS.mastodon = 'Mastodon trending';
    keys.push('mastodon');
  }
  if (config.trends.x && config.xKey) {
    const k = xTrendKey();
    TREND_LABELS[k] = `${xLabel(config.trends.geo)} trends`;
    keys.push(k);
  }
  return keys;
}

// X shares the country box with Google Trends; countries X's docs don't list share the worldwide key.
const xTrendKey = () => `x:${xWoeid(config.trends.geo)}`;
const isXKey = (k) => k.startsWith('x:');

// safeStorage's sync calls are deprecated as of Electron 45. When the OS has rotated its key, the
// token is stored again under the new one (except in snap runs, which never save the config).
async function xToken() {
  const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(config.xKey, 'base64'));
  if (shouldReEncrypt && !snapPath) {
    config.xKey = (await safeStorage.encryptStringAsync(result)).toString('base64');
    saveConfig();
  }
  return result;
}

function fetchTrend(key) {
  if (key === 'bluesky') return fetchBlueskyTrends(config.perSource);
  if (key === 'mastodon') return fetchMastodonLinks(config.perSource);
  return fetchGoogleTrends(config.trends.geo, config.perSource);
}

// Refresh now: everything except Reddit fetches immediately; Reddit goes as soon as its
// one-a-minute window allows, as a combined request so every subreddit updates together.
// X keeps its own 30-minute schedule, so the cost of X trends doesn't depend on clicks.
async function refreshNow() {
  // The crawl starts a fresh pass, so the open panel's headline leaves the screen.
  closePreview();
  combinedNext = true;
  scheduleReddit(lastRedditAt + REDDIT_GAP_MS - Date.now());
  await Promise.all([hnTick(), youtubeTick(), outletsTick(), trendsTick(), chanTick()]);
  publish({ restart: true });
}

// Each outlet is a different site, so there is no shared rate limit to space requests for.
let outletsTimer = null;
async function outletsTick() {
  if (heldForGame(outletsTick)) return;
  clearTimeout(outletsTimer);
  for (const o of config.outlets) {
    try {
      cache.outlets[o.url] = { items: await deadline(fetchOutlet(o, config.perSource), o.title), fetchedAt: Date.now() };
      errors.delete(o.title);
    } catch (e) {
      errors.set(o.title, e.message);
    }
  }
  publish();
  outletsTimer = setTimeout(outletsTick, OUTLETS_EVERY_MS);
}

let hnTimer = null;
async function hnTick() {
  if (heldForGame(hnTick)) return;
  clearTimeout(hnTimer);
  if (config.hackerNews) {
    try {
      cache.hn = { items: await deadline(fetchHackerNews(config.perSource), 'Hacker News'), fetchedAt: Date.now() };
      errors.delete('Hacker News');
    } catch (e) {
      errors.set('Hacker News', e.message);
    }
    publish();
  }
  hnTimer = setTimeout(hnTick, HN_EVERY_MS);
}

let trendsTimer = null;
async function trendsTick() {
  if (heldForGame(trendsTick)) return;
  clearTimeout(trendsTimer);
  for (const k of trendKeys().filter((key) => !isXKey(key))) {
    try {
      const items = await deadline(fetchTrend(k), TREND_LABELS[k]);
      cache.trends[k] = { items, fetchedAt: Date.now() };
      errors.delete(TREND_LABELS[k]);
    } catch (e) {
      errors.set(TREND_LABELS[k], e.message);
    }
  }
  publish();
  trendsTimer = setTimeout(trendsTick, TRENDS_EVERY_MS);
}

// A list fetched less than 30 min ago (before a restart, or by the key check on save) is used
// as it is, and the next request waits out the rest of the 30 min.
let xTimer = null;
async function xTick() {
  if (heldForGame(xTick)) return;
  clearTimeout(xTimer);
  const k = trendKeys().find(isXKey);
  if (!k) return;
  const age = Date.now() - (cache.trends[k]?.fetchedAt ?? 0);
  if (age < X_EVERY_MS) {
    xTimer = setTimeout(xTick, X_EVERY_MS - age);
    return;
  }
  try {
    cache.trends[k] = { items: await deadline(fetchXTrends(await xToken(), config.trends.geo, config.perSource), TREND_LABELS[k]), fetchedAt: Date.now() };
    errors.delete(TREND_LABELS[k]);
  } catch (e) {
    errors.set(TREND_LABELS[k], e.message);
  }
  publish();
  xTimer = setTimeout(xTick, X_EVERY_MS);
}

let youtubeTimer = null;
async function youtubeTick() {
  if (heldForGame(youtubeTick)) return;
  clearTimeout(youtubeTimer);
  for (const [i, ch] of config.youtube.entries()) {
    if (i > 0) await new Promise((r) => setTimeout(r, YOUTUBE_GAP_MS));
    try {
      cache.youtube[ch.id] = { items: await deadline(fetchYoutube(ch, config.perSource), `YouTube ${ch.title}`), fetchedAt: Date.now() };
      errors.delete(`YouTube ${ch.title}`);
    } catch (e) {
      errors.set(`YouTube ${ch.title}`, e.message);
    }
  }
  publish();
  youtubeTimer = setTimeout(youtubeTick, YOUTUBE_EVERY_MS);
}

async function chanTick() {
  if (heldForGame(chanTick)) return;
  clearTimeout(chanTimer);
  for (const [i, board] of config.boards.entries()) {
    if (i > 0) await new Promise((r) => setTimeout(r, CHAN_GAP_MS));
    try {
      const got = await deadline(fetchBoard(board, config.perSource, cache.chan[board]), `/${board}/`);
      cache.chan[board] = { ...got, fetchedAt: Date.now() };
      errors.delete(`/${board}/`);
    } catch (e) {
      errors.set(`/${board}/`, e.message);
    }
  }
  publish();
  chanTimer = setTimeout(chanTick, CHAN_EVERY_MS);
}

function clamp(v, lo, hi) {
  return Math.min(Math.max(v, lo), hi);
}

function tickerBounds() {
  const ff = FORM_FACTORS[config.formFactor];
  if (ff.docks) {
    const wa = screen.getPrimaryDisplay().workArea;
    const dock = config.dock[config.formFactor];
    const width = ff.w === 'full' ? wa.width : ff.w;
    const height = ff.h === 'full' ? wa.height : ff.h;
    return {
      x: dock === 'right' ? wa.x + wa.width - width : wa.x,
      y: dock === 'bottom' ? wa.y + wa.height - height : wa.y,
      width,
      height,
    };
  }
  const saved = config.floatPos[config.formFactor];
  const display = saved
    ? screen.getDisplayMatching({ x: saved.x, y: saved.y, width: ff.w, height: ff.h })
    : screen.getPrimaryDisplay();
  const wa = display.workArea;
  // Clamped so a position saved on a monitor that's since been unplugged still lands on screen.
  return {
    x: clamp(saved?.x ?? wa.x + wa.width - ff.w - FLOAT_MARGIN, wa.x, wa.x + wa.width - ff.w),
    y: clamp(saved?.y ?? wa.y + wa.height - ff.h - FLOAT_MARGIN, wa.y, wa.y + wa.height - ff.h),
    width: ff.w,
    height: ff.h,
  };
}

function placeTicker() {
  ticker?.setBounds(tickerBounds());
}

// Crawling sideways only makes sense in a one-row window; tall ones always roll.
function effectiveDirection() {
  return FORM_FACTORS[config.formFactor].oneRow ? config.direction : 'roll';
}

function sendControl() {
  const { crawlPxS, rollPxS, holdMs } = SPEEDS[config.speed];
  ticker?.webContents.send('control', {
    paused,
    theme: config.theme,
    formFactor: config.formFactor,
    direction: effectiveDirection(),
    stepPxS: STEP_PX_S,
    crawlPxS,
    rollPxS,
    holdMs,
  });
}

function createTicker() {
  ticker = new BrowserWindow({
    width: 800,
    height: BAND_H,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: config.onTop,
    // Clicking a headline should open the browser without pulling focus away from what you're typing in.
    focusable: false,
    show: false,
    backgroundColor: '#0F2341',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true },
  });
  placeTicker();
  ticker.loadFile(path.join(__dirname, 'renderer', 'ticker.html'));
  ticker.once('ready-to-show', () => ticker.showInactive());
  ticker.webContents.on('did-finish-load', () => {
    sendControl();
    publish();
  });
  ticker.on('closed', () => {
    ticker = null;
  });
}

function openSources() {
  if (sourcesWin) return sourcesWin.focus();
  // Sized to the form's content (1086 px with every field, measured by npm run snap, which flags
  // an overflow). 520 px wide because narrower adds wrapped lines: 1141 px tall at 440, while
  // past 560 nothing more unwraps. On a screen shorter than that the form scrolls.
  const wa = screen.getPrimaryDisplay().workArea;
  sourcesWin = new BrowserWindow({
    width: 520,
    height: Math.min(1110, wa.height),
    useContentSize: true,
    resizable: false,
    title: 'Ticker sources',
    autoHideMenuBar: true,
    backgroundColor: '#0F2341',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true },
  });
  sourcesWin.setMenu(null);
  sourcesWin.loadFile(path.join(__dirname, 'renderer', 'sources.html'));
  sourcesWin.on('closed', () => {
    sourcesWin = null;
  });
}

function applyLayout() {
  // The panel was placed and themed for the old layout.
  closePreview();
  saveConfig();
  placeTicker();
  sendControl();
  refreshTrayMenu();
}

function positionMenu() {
  const ffId = config.formFactor;
  const ff = FORM_FACTORS[ffId];
  if (ff.docks) {
    return ff.docks.map((d) => ({
      label: DOCK_LABELS[d],
      type: 'radio',
      checked: config.dock[ffId] === d,
      click: () => {
        config.dock[ffId] = d;
        applyLayout();
      },
    }));
  }
  return [
    { label: 'Drag the time panel to move', enabled: false },
    {
      label: 'Back to bottom-right corner',
      click: () => {
        delete config.floatPos[ffId];
        applyLayout();
      },
    },
  ];
}

// Long titles are cut to fit a menu; '&' is doubled because Windows menus read it as a shortcut key.
function menuTitle(title) {
  const cut = title.length > 50 ? `${title.slice(0, 49).trimEnd()}…` : title;
  return cut.replaceAll('&', '&&');
}

function buildMenu(headline = null) {
  const oneRow = FORM_FACTORS[config.formFactor].oneRow;
  const radio = (key, value, label, extra = {}) => ({
    label,
    type: 'radio',
    checked: config[key] === value,
    click: () => {
      config[key] = value;
      applyLayout();
    },
    ...extra,
  });
  return Menu.buildFromTemplate([
    ...(headline
      ? [{ label: `Dismiss “${menuTitle(headline.title)}”`, click: () => dismiss(headline.id) }, { type: 'separator' }]
      : []),
    {
      label: 'Pause',
      type: 'checkbox',
      checked: paused,
      click: (item) => {
        paused = item.checked;
        sendControl();
        refreshTrayMenu();
      },
    },
    {
      label: 'Always on top',
      type: 'checkbox',
      checked: config.onTop,
      click: (item) => {
        config.onTop = item.checked;
        saveConfig();
        ticker?.setAlwaysOnTop(config.onTop);
        panel?.setAlwaysOnTop(config.onTop);
        refreshTrayMenu();
      },
    },
    { type: 'separator' },
    { label: 'Theme', submenu: THEMES.map((t) => radio('theme', t.id, t.label)) },
    {
      label: 'Form factor',
      submenu: Object.entries(FORM_FACTORS).map(([id, ff]) => radio('formFactor', id, ff.label)),
    },
    {
      label: 'Scroll',
      submenu: [
        radio('direction', 'crawl', 'Crawl sideways', {
          enabled: oneRow,
          checked: effectiveDirection() === 'crawl',
        }),
        radio('direction', 'roll', oneRow ? 'Roll up, one headline at a time' : 'Roll up', {
          checked: effectiveDirection() === 'roll',
        }),
      ],
    },
    { label: 'Position', submenu: positionMenu() },
    {
      label: 'Speed',
      submenu: Object.entries(SPEEDS).map(([id, s]) => radio('speed', id, s.label)),
    },
    { type: 'separator' },
    { label: 'Refresh now', click: () => refreshNow() },
    { label: 'Edit sources…', click: openSources },
    { type: 'separator' },
    { label: 'Quit ticker', click: () => app.quit() },
  ]);
}

function refreshTrayMenu() {
  tray?.setContextMenu(buildMenu());
}

// 16×16 icon drawn in code: a navy tile with an orange and a green bar, matching the source tags.
function trayIcon() {
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let [r, g, b] = [0x0f, 0x23, 0x41];
      if (y >= 4 && y <= 6 && x >= 2 && x <= 13) [r, g, b] = [0xff, 0x45, 0x00];
      if (y >= 9 && y <= 11 && x >= 2 && x <= 9) [r, g, b] = [0x78, 0x99, 0x22];
      const o = (y * size + x) * 4; // BGRA
      buf[o] = b;
      buf[o + 1] = g;
      buf[o + 2] = r;
      buf[o + 3] = 0xff;
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function parseNames(text, pattern, strip) {
  const ok = [];
  const bad = [];
  for (const raw of String(text).split(/[\s,]+/).filter(Boolean)) {
    const name = strip(raw);
    if (pattern.test(name)) {
      if (!ok.includes(name)) ok.push(name);
    } else bad.push(raw);
  }
  return { ok, bad };
}

ipcMain.handle('sources:get', () => ({
  subreddits: config.subreddits,
  hackerNews: config.hackerNews,
  youtube: config.youtube.map((c) => c.handle ?? c.id),
  outlets: config.outlets.map((o) => o.key ?? o.url),
  knownOutlets: Object.entries(OUTLET_GROUPS).map(([group, outlets]) => ({ group, names: Object.keys(outlets) })),
  trends: config.trends,
  // The key itself never goes back to the form; it only learns whether one is saved.
  xKeySaved: Boolean(config.xKey),
  boards: config.boards,
  perSource: config.perSource,
}));

// Channels already in the config are reused as they are; new ones cost one page fetch each to find
// the channel ID. Resolution failures are reported per channel and nothing is saved.
async function resolveChannels(text) {
  const ok = [];
  const problems = [];
  for (const raw of String(text).split(/[\s,]+/).filter(Boolean)) {
    const ref = parseYoutubeRef(raw);
    if (!ref) {
      problems.push(`Not a YouTube channel: ${raw} (use @handle or a channel link)`);
      continue;
    }
    const known = config.youtube.find((c) =>
      ref.id ? c.id === ref.id : c.handle?.toLowerCase() === ref.handle.toLowerCase());
    try {
      const ch = known ?? (await resolveYoutubeChannel(ref));
      if (!ok.some((c) => c.id === ch.id)) ok.push(ch);
    } catch (e) {
      problems.push(`Couldn't find ${raw}: ${e.message}`);
    }
  }
  return { ok, problems };
}

// Named outlets resolve with no request; pasted feed links already in the config are reused as
// they are, and new ones are fetched once to check them and take their name.
async function resolveOutlets(text) {
  const ok = [];
  const problems = [];
  for (const raw of String(text).split(/[\s,]+/).filter(Boolean)) {
    const ref = parseOutletRef(raw);
    if (!ref) {
      problems.push(`Not a news site name or feed link: ${raw}`);
      continue;
    }
    const known = ref.url && config.outlets.find((o) => o.url === ref.url);
    try {
      const o = known ?? (await resolveOutlet(ref));
      if (!ok.some((x) => x.url === o.url)) ok.push(o);
    } catch (e) {
      problems.push(`Couldn't use ${raw}: ${e.message}`);
    }
  }
  return { ok, problems };
}

ipcMain.handle('sources:save', async (_e, input) => {
  const subs = parseNames(input.subreddits, SUBREDDIT_NAME, (s) => s.replace(/^\/?r\//i, '').replace(/\/$/, ''));
  const boards = parseNames(input.boards, BOARD_NAME, (s) => s.replace(/\//g, '').toLowerCase());
  const perSource = Number(input.perSource);
  const problems = [];
  if (subs.bad.length) problems.push(`Not subreddit names: ${subs.bad.join(', ')}`);
  if (boards.bad.length) problems.push(`Not board names: ${boards.bad.join(', ')}`);
  if (!Number.isInteger(perSource) || perSource < 3 || perSource > 25) problems.push('Headlines per source must be 3–25');
  const channels = await resolveChannels(input.youtube ?? '');
  problems.push(...channels.problems);
  const outlets = await resolveOutlets(input.outlets ?? '');
  problems.push(...outlets.problems);
  const geo = String(input.trends?.geo ?? '').trim().toUpperCase();
  const trends = {
    google: Boolean(input.trends?.google),
    geo,
    bluesky: Boolean(input.trends?.bluesky),
    mastodon: Boolean(input.trends?.mastodon),
    x: Boolean(input.trends?.x),
  };
  const hackerNews = Boolean(input.hackerNews);
  if (!GEO.test(geo)) problems.push('Country must be a two-letter code, like US or GB');
  const newToken = String(input.xToken ?? '').trim();
  if (trends.x && !newToken && !config.xKey) problems.push('X trends need your X API Bearer Token');
  const anyToggle = trends.google || trends.bluesky || trends.mastodon || trends.x || hackerNews;
  const listed = subs.ok.length + boards.ok.length + channels.ok.length + outlets.ok.length;
  if (listed === 0 && !anyToggle) problems.push('Add at least one source');
  // A blank key box keeps the saved key. A new key is checked by fetching the first list with it,
  // which costs what any refresh costs and fills the ticker straight away. It goes last so a form
  // that fails for another reason doesn't pay for a request.
  let xChecked = null;
  if (!problems.length && newToken) {
    try {
      xChecked = await deadline(fetchXTrends(newToken, geo, perSource), 'X trends');
    } catch (e) {
      problems.push(`X didn't accept the key: ${e.message}`);
    }
  }
  if (problems.length) return { ok: false, problems };

  const perSourceChanged = perSource !== config.perSource;
  Object.assign(config, {
    subreddits: subs.ok,
    hackerNews,
    youtube: channels.ok,
    outlets: outlets.ok,
    trends,
    boards: boards.ok,
    perSource,
  });
  if (newToken) {
    config.xKey = (await safeStorage.encryptStringAsync(newToken)).toString('base64');
    cache.trends[xTrendKey()] = { items: xChecked, fetchedAt: Date.now() };
  }
  saveConfig();
  [...errors.keys()]
    .filter((k) => !config.subreddits.some((s) => k === `r/${s}`) && !config.boards.some((b) => k === `/${b}/`))
    .forEach((k) => errors.delete(k));
  if (perSourceChanged) {
    // Both can be re-cut from what's cached; top-ups fetched at the old size refill on their next turn.
    for (const [b, c] of Object.entries(cache.chan)) {
      if (c.threads) c.items = rankThreads(b, c.threads, perSource, Date.now());
    }
    for (const s of config.subreddits) if (cache.reddit[s]) mergeReddit(s);
  }
  publish();
  hnTick();
  chanTick();
  youtubeTick();
  outletsTick();
  trendsTick();
  xTick();
  // The next Reddit request is the combined feed, so newly added subreddits arrive with it.
  combinedNext = true;
  scheduleReddit(lastRedditAt + REDDIT_GAP_MS - Date.now());
  return { ok: true };
});

ipcMain.on('open', (_e, url) => {
  let u;
  try {
    u = new URL(url);
  } catch {
    return;
  }
  // Only links the ticker itself has shown: a Google Trends topic opens its news article, which can be
  // on any site, so a fixed host list no longer fits. The page can't make the app open anything else.
  if (u.protocol !== 'https:') return;
  for (const p of published.values()) {
    if (p.item.url === url) return void shell.openExternal(u.href);
  }
});

// A link inside the panel's text: an article's own links can be plain http, unlike headlines.
ipcMain.on('open:link', (_e, url) => {
  if (typeof url !== 'string' || !panelLinks.has(url)) return;
  shell.openExternal(url);
});

ipcMain.on('shown', (_e, id) => {
  if (typeof id !== 'string' || id.length > 200) return;
  shown.set(id, Date.now());
  shownDirty = true;
});

// Right-clicking a headline adds Dismiss to the top of the usual menu.
// A menu only takes Escape and the arrow keys when its window is the foreground window; otherwise
// they go to the app in front and the menu can't be dismissed. The ticker never is foreground
// (focusable: false), so the menu opens on a small transparent window that is, made on first use.
// It sits in the cursor display's corner rather than under the cursor, so the ticker still sees the
// mouse over the headline and holds it, and its panel, while the menu is open.
// Hiding a window doesn't move the focus off it (Chromium hides without activating anything), so
// the host blurs first, which activates the next window down. The host isn't always-on-top, so
// that window is the app you were in rather than the ticker or the taskbar.
let menuHost = null;
let openMenu = null; // only the latest menu's close may hide the host
ipcMain.on('menu', (_e, id) => {
  if (!ticker) return;
  if (!menuHost) {
    menuHost = new BrowserWindow({
      width: 1,
      height: 1,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      show: false,
    });
    menuHost.on('closed', () => {
      menuHost = null;
    });
  }
  const { x, y } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  menuHost.setBounds({ x, y, width: 1, height: 1 });
  // Windows lets it take the foreground because the right-click was the last input, and it went to this app.
  menuHost.show();
  const menu = buildMenu(publishedItem(id));
  openMenu = menu;
  menu.popup({
    window: menuHost,
    callback: () => {
      if (openMenu !== menu || !menuHost) return;
      openMenu = null;
      // A click into another app already gave that app the focus; blurring then would take it away.
      if (menuHost.isFocused()) menuHost.blur();
      menuHost.hide();
    },
  });
});

let dragFrom = null;
ipcMain.on('drag:start', () => {
  if (ticker && !FORM_FACTORS[config.formFactor].docks) dragFrom = ticker.getBounds();
});
ipcMain.on('drag:move', (_e, dx, dy) => {
  if (!dragFrom || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
  ticker.setPosition(Math.round(dragFrom.x + dx), Math.round(dragFrom.y + dy));
});
ipcMain.on('drag:end', () => {
  if (!dragFrom) return;
  dragFrom = null;
  const [x, y] = ticker.getPosition();
  config.floatPos[config.formFactor] = { x, y };
  saveConfig();
});

// ---- Hover panel: rest the mouse on a headline and its article or post opens beside the ticker.
// One window, made on first use and hidden between previews. Like the ticker it never takes focus.
const PANEL_W = 520;
const PANEL_H = 440;
const PANEL_GAP = 4; // keeps the ticker's edge visible between the two windows
// After the mouse leaves both the headline and the panel. Long enough to cross the gap between
// them, or cut a corner on the way up, without the panel closing.
const PANEL_CLOSE_MS = 500;
// Articles, comments and posts fetched for a panel are reused when it reopens within this time.
const PREVIEW_KEEP_MS = 10 * 60_000;

let panel = null;
let panelLoaded = null; // resolves once panel.html has loaded
let preview = null; // { item, got: {part: {loading} | {value} | {error}} } while a panel is open
let overHeadline = null; // id of the headline under the mouse, as the ticker reports it
let overPanel = false;
let panelCloseTimer = null;
const previewCache = new Map(); // `${part} ${key}` -> { at, value }

function createPanel() {
  panel = new BrowserWindow({
    width: PANEL_W,
    height: PANEL_H,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    // Follows the ticker: a panel pinned above everything floats over a full-screen game while the
    // ticker itself is hidden behind it.
    alwaysOnTop: config.onTop,
    focusable: false,
    show: false,
    backgroundColor: '#0F2341',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true },
  });
  panelLoaded = new Promise((r) => panel.webContents.once('did-finish-load', r));
  panel.loadFile(path.join(__dirname, 'renderer', 'panel.html'));
  panel.on('closed', () => {
    panel = null;
  });
}

// One-row tickers put the panel over the headline, on whichever side of the bar has room: above a
// band docked at the bottom, below one docked at the top. Tall ones put it beside the box, level
// with the headline. rect is the headline's box inside the ticker window.
function panelBounds(rect) {
  const t = ticker.getBounds();
  const wa = screen.getDisplayMatching(t).workArea;
  const width = Math.min(PANEL_W, wa.width);
  const height = Math.min(PANEL_H, wa.height);
  let x;
  let y;
  if (FORM_FACTORS[config.formFactor].oneRow) {
    const above = t.y - wa.y;
    const below = wa.y + wa.height - (t.y + t.height);
    x = t.x + rect.left;
    y = above >= height + PANEL_GAP || above >= below ? t.y - height - PANEL_GAP : t.y + t.height + PANEL_GAP;
  } else {
    const left = t.x - wa.x;
    const right = wa.x + wa.width - (t.x + t.width);
    x = left >= width + PANEL_GAP || left >= right ? t.x - width - PANEL_GAP : t.x + t.width + PANEL_GAP;
    y = t.y + rect.top;
  }
  return {
    x: Math.round(clamp(x, wa.x, wa.x + wa.width - width)),
    y: Math.round(clamp(y, wa.y, wa.y + wa.height - height)),
    width,
    height,
  };
}

// The links in the panel's current text, the only addresses a click in the panel may open.
let panelLinks = new Set();

function sendPreview() {
  const view = previewView(preview.item, preview.got);
  panelLinks = viewLinks(view);
  panel.webContents.send('preview', { theme: config.theme, item: preview.item, ...view });
}

async function openPreview(id, rect) {
  const item = publishedItem(id);
  if (!item || !ticker) return;
  clearTimeout(panelCloseTimer);
  panelCloseTimer = null;
  const current = { item, got: {} };
  preview = current;
  watchCursor();
  if (!panel) createPanel();
  panel.setBounds(panelBounds(rect));
  await panelLoaded;
  if (preview !== current) return; // closed, or another headline's panel opened, while it loaded
  for (const [part, key] of previewRequests(item)) {
    const hit = previewCache.get(`${part} ${key}`);
    if (hit && Date.now() - hit.at < PREVIEW_KEEP_MS) {
      current.got[part] = { value: hit.value };
      continue;
    }
    current.got[part] = { loading: true };
    deadline(fetchPreviewPart(part, key, item), `${item.source} preview`).then(
      (value) => {
        const now = Date.now();
        for (const [k, c] of previewCache) if (now - c.at > PREVIEW_KEEP_MS) previewCache.delete(k);
        previewCache.set(`${part} ${key}`, { at: now, value });
        return { value };
      },
      (e) => ({ error: e.message }),
    ).then((state) => {
      current.got[part] = state;
      if (preview === current) sendPreview();
    });
  }
  // Shown once the panel has drawn this headline (preview:drawn), so the last one never flashes up.
  sendPreview();
}

function closePreview() {
  clearTimeout(panelCloseTimer);
  panelCloseTimer = null;
  if (!preview) return;
  preview = null;
  overPanel = false;
  panel?.hide();
  ticker?.webContents.send('preview:open', null);
}

// mouseleave never arrives when a window opens over the ticker or panel, a game captures the
// mouse, or the right-click menu takes it (after Refresh now the crawl stayed held until you
// hovered and left again), so the renderers go on believing the mouse is still there. The cursor's
// position is the truth: outside both windows means nothing is hovered, whatever the renderers
// last said. Watched from the moment the mouse enters the ticker until it is out and no panel is open.
const CURSOR_WATCH_MS = 250;
let cursorWatch = null;

// Swapped by snapPreviews, which drives the panel with synthetic events and no real mouse.
let cursorPoint = () => screen.getCursorScreenPoint();
const within = (b, p) => p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;

function watchCursor() {
  if (cursorWatch) return;
  cursorWatch = setInterval(() => {
    // Quitting closes the ticker while the watch may still be running.
    if (!ticker || ticker.isDestroyed()) {
      clearInterval(cursorWatch);
      cursorWatch = null;
      return;
    }
    const p = cursorPoint();
    if (within(ticker.getBounds(), p)) return;
    if (panel?.isVisible() && within(panel.getBounds(), p)) return;
    overPanel = false;
    overHeadline = null;
    ticker?.webContents.send('hover:clear');
    previewHoverChanged();
    if (!preview) {
      clearInterval(cursorWatch);
      cursorWatch = null;
    }
  }, CURSOR_WATCH_MS);
}
ipcMain.on('hover', watchCursor);

// The panel stays while the mouse is on its headline or on the panel itself.
function previewHoverChanged() {
  if (!preview) return;
  if (overPanel || overHeadline === preview.item.id) {
    clearTimeout(panelCloseTimer);
    panelCloseTimer = null;
  } else if (!panelCloseTimer) {
    panelCloseTimer = setTimeout(closePreview, PANEL_CLOSE_MS);
  }
}

ipcMain.on('preview:dwell', (_e, id, rect) => {
  if (typeof id !== 'string' || !Number.isFinite(rect?.left) || !Number.isFinite(rect?.top)) return;
  openPreview(id, rect);
});
ipcMain.on('preview:drawn', (_e, id) => {
  if (!preview || preview.item.id !== id || panel.isVisible()) return;
  panel.showInactive();
  ticker?.webContents.send('preview:open', id);
});
ipcMain.on('preview:over', (_e, id) => {
  overHeadline = typeof id === 'string' ? id : null;
  previewHoverChanged();
});
ipcMain.on('preview:over-panel', (_e, inside) => {
  overPanel = inside === true;
  previewHoverChanged();
});


// Stacks captures into one PNG: one-row windows top to bottom, tall ones side by side,
// with a 6 px grey gutter. Captures are cropped to a common size first.
function contactSheet(images, vertical) {
  const GUTTER = 6;
  const w = Math.min(...images.map((i) => i.getSize().width));
  const h = Math.min(...images.map((i) => i.getSize().height));
  const bitmaps = images.map((i) => i.crop({ x: 0, y: 0, width: w, height: h }).toBitmap());
  const W = vertical ? w : images.length * (w + GUTTER) - GUTTER;
  const H = vertical ? images.length * (h + GUTTER) - GUTTER : h;
  const out = Buffer.alloc(W * H * 4, 0x80);
  bitmaps.forEach((bm, n) => {
    const ox = vertical ? 0 : n * (w + GUTTER);
    const oy = vertical ? n * (h + GUTTER) : 0;
    for (let y = 0; y < h; y++) bm.copy(out, ((oy + y) * W + ox) * 4, y * w * 4, (y + 1) * w * 4);
  });
  return nativeImage.createFromBitmap(out, { width: W, height: H });
}

async function capture(crop) {
  const img = await ticker.webContents.capturePage();
  const { width, height } = img.getSize();
  // One-row captures take the right end, where several headlines and their tags are on screen
  // even when the first headline is very long.
  const w = Math.min(width, crop.w);
  return img.crop({ x: crop.fromRight ? width - w : 0, y: 0, width: w, height: Math.min(height, crop.h) });
}

// Hover panel, driven the way the mouse drives it: events in the ticker and the panel, timed in
// real time. Then one panel per kind of source on the ticker, reported as numbers, each captured
// beside the snap (snap-panel-reddit.png and so on).
async function snapPreviews() {
  const tdbg = () => ticker.webContents.executeJavaScript('window.tickerDebug()');
  const { firstOnTrack: [lead], dwellMs } = await tdbg();
  const insideTicker = () => {
    const t = ticker.getBounds();
    return { x: t.x + Math.floor(t.width / 2), y: t.y + Math.floor(t.height / 2) };
  };
  cursorPoint = insideTicker;
  await ticker.webContents.executeJavaScript(`(() => {
    document.getElementById('wrap').dispatchEvent(new MouseEvent('mouseenter'));
    const el = [...document.querySelectorAll('#track .item')].find((e) => e.dataset.id === ${JSON.stringify(lead)});
    el.querySelector('.hl').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
  })()`);
  await sleep(dwellMs / 2);
  const early = { open: Boolean(preview), dwelling: (await tdbg()).dwelling === lead };
  await sleep(dwellMs / 2 + 600);
  console.log(`dwell (${dwellMs} ms): halfway panel open ${early.open}, line filling ${early.dwelling}; 0.6 s after, panel ${preview?.item.id === lead ? 'open' : 'NOT OPEN'}, `
    + `visible ${panel?.isVisible()}, at ${JSON.stringify(panel?.getBounds())} beside ticker ${JSON.stringify(ticker.getBounds())}`);
  // The mouse moves from the headline onto the panel: the panel stays and the ticker holds still.
  await panel.webContents.executeJavaScript(`document.documentElement.dispatchEvent(new MouseEvent('mouseenter'))`);
  await ticker.webContents.executeJavaScript(`document.getElementById('wrap').dispatchEvent(new MouseEvent('mouseleave'))`);
  await sleep(300);
  const a = await tdbg();
  await sleep(1000);
  const b = await tdbg();
  // A wheel turn over the panel, as Chromium receives it from the OS, scrolls the text.
  const top = () => panel.webContents.executeJavaScript(`document.getElementById('scroller').scrollTop`);
  const top0 = await top();
  for (let i = 0; i < 3; i++) panel.webContents.sendInputEvent({ type: 'mouseWheel', x: 200, y: 200, deltaX: 0, deltaY: -120, canScroll: true });
  await sleep(500);
  console.log(`on the panel: open ${Boolean(preview)}, ticker held ${a.travelled === b.travelled}, headline marked ${b.previewOpen === lead}, `
    + `wheel scrolled the text ${top0} -> ${await top()} px`);
  await panel.webContents.executeJavaScript(`document.documentElement.dispatchEvent(new MouseEvent('mouseleave'))`);
  await sleep(300);
  const stillOpen = Boolean(preview);
  await sleep(400);
  const c = await tdbg();
  await sleep(1000);
  const d = await tdbg();
  console.log(`leaving both: open 0.3 s later ${stillOpen}, 0.7 s later ${Boolean(preview)}, visible ${panel.isVisible()}; `
    + `ticker moved ${Math.round(d.travelled - c.travelled)} px in the next second over ${d.frames - c.frames} frames `
    + `(held by: hover ${d.hovering}, pause ${d.paused}, panel ${d.previewOpen})`);

  // A game opens over the ticker: no mouseleave reaches either window, the cursor just ends up
  // somewhere else. The panel must close, and the ticker must stop believing it is hovered.
  await ticker.webContents.executeJavaScript(`(() => {
    document.getElementById('wrap').dispatchEvent(new MouseEvent('mouseenter'));
    const el = [...document.querySelectorAll('#track .item')].find((e) => e.dataset.id === ${JSON.stringify(lead)});
    el.querySelector('.hl').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
  })()`);
  await sleep(dwellMs + 600);
  const reopened = Boolean(preview);
  cursorPoint = () => ({ x: -10_000, y: -10_000 });
  await sleep(CURSOR_WATCH_MS + PANEL_CLOSE_MS + 300);
  const stuck = await tdbg();
  console.log(`covered window, no mouseleave: panel was open ${reopened}, 1 s after the cursor left it open ${Boolean(preview)}, `
    + `ticker hovering ${stuck.hovering}`);
  // Right-click > Refresh now: the menu takes the mouse, so the ticker gets mouseenter and never
  // mouseleave, with no panel open. The crawl must start again once the cursor is elsewhere.
  await ticker.webContents.executeJavaScript(`document.getElementById('wrap').dispatchEvent(new MouseEvent('mouseenter'))`);
  const held = await tdbg();
  await sleep(CURSOR_WATCH_MS * 2 + 200);
  const m0 = await tdbg();
  await sleep(500);
  const m1 = await tdbg();
  console.log(`menu took the mouse, no mouseleave, no panel: hovering at once ${held.hovering}, `
    + `${CURSOR_WATCH_MS * 2 + 200} ms later ${m0.hovering}, crawl moved ${Math.round(m1.travelled - m0.travelled)} px in the next 0.5 s`);
  // The per-source panels below are opened directly, with nobody hovering; keep them open.
  cursorPoint = insideTicker;

  // A headline still on screen after its source's refresh dropped it (Google Trends rotates its
  // topics within minutes) still opens its panel. The cache is put back afterwards.
  const trendKey = Object.keys(cache.trends).find((k) => k.startsWith('google:') && cache.trends[k].items.length > 1);
  if (trendKey) {
    const kept = cache.trends[trendKey];
    const dropped = kept.items[0];
    cache.trends[trendKey] = { ...kept, items: kept.items.slice(1) };
    const inList = publish().items.some((it) => it.id === dropped.id);
    await openPreview(dropped.id, { left: 40, top: 0 });
    const opened = preview?.item.id === dropped.id;
    closePreview();
    cache.trends[trendKey] = kept;
    publish();
    console.log(`dropped by a refresh: "${dropped.title}" in the list ${inList}, panel opened ${opened}`);
  }

  // The first headline of each kind that comes with a picture, so the picture is checked too (a 4chan
  // thread can have no file); the first of the kind when none has one.
  const firstOfKind = new Map();
  for (const it of publish().items) {
    const had = firstOfKind.get(it.kind);
    if (!had || (!had.preview?.image && it.preview?.image)) firstOfKind.set(it.kind, it);
  }
  for (const it of firstOfKind.values()) {
    const started = Date.now();
    await openPreview(it.id, { left: 40, top: 0 });
    while ((Object.values(preview.got).some((g) => g.loading) || !panel.isVisible()) && Date.now() - started < 45_000) await sleep(200);
    await sleep(300);
    // The picture loads in the panel after the text; give it up to 5 s more.
    let d = await panel.webContents.executeJavaScript('window.panelDebug()');
    for (const t = Date.now(); d.image && !d.image.loaded && Date.now() - t < 5000; await sleep(200)) {
      d = await panel.webContents.executeJavaScript('window.panelDebug()');
    }
    const asked = previewView(it, preview.got).image;
    const pic = d.image ? `${d.image.w}x${d.image.h} from ${new URL(d.image.src).hostname}${d.image.loaded ? '' : ' NOT LOADED'}`
      : asked ? `FAILED ${asked}` : 'none';
    console.log(`panel ${it.kind.padEnd(8)} ${String(Date.now() - started).padStart(5)} ms  sections ${JSON.stringify(d.sections)}  `
      + `${d.paragraphs} blocks, ${d.links} links, ${d.chars} ch, scrolls ${d.scrolls}, face ${d.bodyFont}, picture ${pic}  "${d.status}"  ${it.title.slice(0, 50)}`);
    const file = snapPath.replace(/\.png$/i, `-panel-${it.kind}.png`);
    fs.writeFileSync(file, (await panel.webContents.capturePage()).toPNG());
    closePreview();
  }
}

// npm run snap [-- --form=widget --dir=roll --theme=phosphor --speed=superfast --only=youtube,bluesky --sheet]
// --sheet captures every theme into one image; without it, one capture plus a sources-window check.
async function runSnap() {
  const started = Date.now();
  // Wait for every source (not just the first) so captures show all tag kinds; give up after 2 min.
  const ready = (p) => p.items.length > 0 && p.waiting.length === 0;
  while (!ready(publish()) && Date.now() - started < 120_000) await sleep(500);
  const p = publish();
  console.log(`items=${p.items.length} waiting=${p.waiting.join(',') || '-'} errors=${JSON.stringify(p.errors)}`);
  // Mixing: the longest stretch of one kind of source, the opening order, and nothing over a day
  // old outside trends and most-viewed lists.
  let run = 1;
  let longest = { n: 1, kind: p.items[0]?.kind };
  for (let i = 1; i < p.items.length; i++) {
    run = p.items[i].kind === p.items[i - 1].kind ? run + 1 : 1;
    if (run > longest.n) longest = { n: run, kind: p.items[i].kind };
  }
  const byViewsTitles = new Set(config.outlets.filter((o) => o.byViews).map((o) => o.title));
  const tooOld = p.items.filter((it) => !['gtrends', 'bluesky', 'mastodon', 'x'].includes(it.kind) && !byViewsTitles.has(it.source)
    && (it.activeAt ?? it.postedAt) != null && Date.now() - (it.activeAt ?? it.postedAt) > MAX_AGE_MS).length;
  const unseenCount = p.items.findIndex((it) => shown.has(it.id));
  console.log(`mix: longest run ${longest.n} (${longest.kind}), opens ${p.items.slice(0, 10).map((it) => it.kind).join(' ')}; `
    + `over a day old: ${tooOld}; unseen first: ${unseenCount < 0 ? p.items.length : unseenCount} then ${p.items.length - (unseenCount < 0 ? p.items.length : unseenCount)} seen`);
  const oneRow = FORM_FACTORS[config.formFactor].oneRow;
  const crop = oneRow ? { w: 1100, h: BAND_H, fromRight: true } : { w: 420, h: 1000 };

  if (process.argv.includes('--sheet')) {
    const shots = [];
    for (const t of THEMES) {
      config.theme = t.id;
      sendControl();
      await sleep(2500);
      shots.push(await capture(crop));
      const d = await ticker.webContents.executeJavaScript('window.tickerDebug()');
      console.log(`${t.id.padEnd(14)} ${JSON.stringify(d)}`);
    }
    fs.writeFileSync(snapPath, contactSheet(shots, oneRow).toPNG());
    console.log(`sheet: ${snapPath}`);
    return app.quit();
  }

  await sleep(4000);
  fs.writeFileSync(snapPath, (await capture({ w: 99999, h: 99999 })).toPNG());
  console.log(`snap: ${snapPath}`);
  console.log(`renderer: ${JSON.stringify(await ticker.webContents.executeJavaScript('window.tickerDebug()'))}`);
  // Measured in the renderer over 2 s, so it shows the speed setting actually reached the scroll.
  const pxS = await ticker.webContents.executeJavaScript(`new Promise((r) => {
    const a = window.tickerDebug().travelled, t = performance.now();
    setTimeout(() => r((window.tickerDebug().travelled - a) / ((performance.now() - t) / 1000)), 2000);
  })`);
  const s = SPEEDS[config.speed];
  const expected = effectiveDirection() === 'crawl' ? s.crawlPxS : oneRow ? 'stepped, holds' : s.rollPxS;
  console.log(`scroll: ${Math.round(pxS)} px/s at ${config.speed} (expected ${expected})`);
  // A fullscreen game in front: the crawl stops drawing and a fetch that comes due waits for the
  // game to go, then runs.
  const dbg = () => ticker.webContents.executeJavaScript('window.tickerDebug()');
  setGaming(true);
  await sleep(500);
  const g1 = await dbg();
  hnTick();
  const hnHeld = heldTicks.has(hnTick);
  await sleep(1000);
  const g2 = await dbg();
  const hnBefore = cache.hn?.fetchedAt ?? 0;
  setGaming(false);
  for (let i = 0; i < 60 && (cache.hn?.fetchedAt ?? 0) === hnBefore; i++) await sleep(250);
  const g3 = await dbg();
  const gameOk = !g1.looping && g2.frames === g1.frames && g2.travelled === g1.travelled && hnHeld
    && (!config.hackerNews || cache.hn.fetchedAt > hnBefore) && g3.looping && g3.frames > g2.frames;
  console.log(`game: frames ${g1.frames} -> ${g2.frames} during, ${g3.frames} after; Hacker News held ${hnHeld}, `
    + `fetched after ${(cache.hn?.fetchedAt ?? 0) > hnBefore}${gameOk ? '' : ' (FAILED)'}`);
  // --game stops here, before the sources window, which takes focus.
  if (process.argv.includes('--game')) return app.quit();
  // Refresh now: every non-Reddit source refetches, and the crawl restarts its pass.
  const before = Date.now();
  await refreshNow();
  await sleep(500);
  const refreshed = [
    ...(config.hackerNews ? [cache.hn?.fetchedAt ?? 0] : []),
    ...config.youtube.map((c) => cache.youtube[c.id]?.fetchedAt ?? 0),
    ...config.outlets.map((o) => cache.outlets[o.url]?.fetchedAt ?? 0),
    ...trendKeys().map((k) => cache.trends[k]?.fetchedAt ?? 0),
    ...config.boards.map((b) => cache.chan[b]?.fetchedAt ?? 0),
  ].filter((t) => t >= before).length;
  const after = await ticker.webContents.executeJavaScript('window.tickerDebug()');
  console.log(`refresh now: ${refreshed} sources refetched, crawl restarted at ${after.firstOnTrack[0]}, offset ${after.offset}`);
  // Dismiss the leading headline the way the right-click menu does (snap runs don't save it).
  const target = after.firstOnTrack[0];
  const menuLabel = buildMenu(publishedItem(target)).items[0].label;
  dismiss(target);
  await sleep(300);
  const gone = await ticker.webContents.executeJavaScript('window.tickerDebug()');
  console.log(`dismiss: menu "${menuLabel}"; on track now ${gone.firstOnTrack[0]} at offset ${gone.offset}; `
    + `still on track ${gone.firstOnTrack.includes(target)}, still published ${published.has(target)}, list ${after.listLength} -> ${gone.listLength}`);
  await snapPreviews();
  if (!FORM_FACTORS[config.formFactor].docks) {
    // Drag path without drag:end, which would save the position into the real config.
    const before = ticker.getPosition();
    await ticker.webContents.executeJavaScript('window.ticker.dragStart(); window.ticker.dragMove(-50, -40)');
    await sleep(300);
    console.log(`drag: ${before} -> ${ticker.getPosition()} (expected -50,-40)`);
  }
  // Sources window: load it and submit invalid input, which must be rejected without touching config.
  openSources();
  await new Promise((r) => sourcesWin.webContents.once('did-finish-load', r));
  // The window isn't resizable, so every field must fit without scrolling.
  const fit = await sourcesWin.webContents.executeJavaScript(
    // The form fills in after load (an IPC round trip), and the list of named sites is part of its
    // height, so wait for it. The body, not scrollHeight: scrollHeight never reads less than the
    // window, hiding the spare room.
    `new Promise((done) => {
      const measure = () => document.getElementById('known-outlets').childElementCount
        ? done({ content: Math.ceil(document.body.getBoundingClientRect().height), window: innerHeight })
        : setTimeout(measure, 20);
      measure();
    })`,
  );
  console.log(`sources form: ${fit.content}px in a ${fit.window}px window${fit.content > fit.window ? ' (OVERFLOWS)' : ''}`);
  const rejected = await sourcesWin.webContents.executeJavaScript(
    `window.ticker.getSources().then((c) => window.ticker.saveSources({ subreddits: 'r/ok_sub not-a-sub!', youtube: 'Reuters @AssociatedPress', boards: '/g/ toolong', perSource: 99, trends: { x: true } }).then((res) => ({ loaded: c, res })))`,
  );
  console.log(`sources: ${JSON.stringify(rejected)}`);
  // The current sources, valid as they are, plus X with a made-up key: X refuses it (unbilled) and
  // nothing may be saved.
  const keyBefore = config.xKey;
  const xRefused = await sourcesWin.webContents.executeJavaScript(
    `window.ticker.getSources().then((c) => window.ticker.saveSources({
      subreddits: c.subreddits.join(' '), hackerNews: c.hackerNews, youtube: c.youtube.join(' '), outlets: c.outlets.join(' '),
      trends: { ...c.trends, x: true }, xToken: 'not-a-real-token', boards: c.boards.join(' '), perSource: c.perSource,
    }))`,
  );
  console.log(`sources, X with a wrong key: ${JSON.stringify(xRefused)}; key ${config.xKey === keyBefore ? 'unchanged' : 'CHANGED'}`);
  app.quit();
}

function loadConfig() {
  const saved = readJson(userFile('config.json'), {});
  // Before form factors existed the band's edge was stored as `position`.
  if (saved.position) {
    saved.dock = { ...DEFAULTS.dock, ...saved.dock, band: saved.position };
    delete saved.position;
  }
  const c = {
    ...DEFAULTS,
    ...saved,
    dock: { ...DEFAULTS.dock, ...saved.dock },
    trends: { ...DEFAULTS.trends, ...saved.trends },
    floatPos: { ...saved.floatPos },
  };
  // Named outlets take their address from OUTLETS, so a feed that moves is fixed for saved configs too.
  c.outlets = c.outlets.map((o) => (o.key && OUTLETS[o.key] ? { key: o.key, ...OUTLETS[o.key] } : o));
  if (!FORM_FACTORS[c.formFactor]) c.formFactor = DEFAULTS.formFactor;
  if (!THEMES.some((t) => t.id === c.theme)) c.theme = DEFAULTS.theme;
  if (!SPEEDS[c.speed]) c.speed = DEFAULTS.speed;
  return c;
}

// Snap runs override the layout in memory only; nothing in snap mode calls saveConfig.
function applySnapOverrides() {
  if (FORM_FACTORS[argVal('form')]) config.formFactor = argVal('form');
  if (['crawl', 'roll'].includes(argVal('dir'))) config.direction = argVal('dir');
  if (THEMES.some((t) => t.id === argVal('theme'))) config.theme = argVal('theme');
  if (SPEEDS[argVal('speed')]) config.speed = argVal('speed');
}

// Snap runs skip the lock so they work while your everyday ticker is running.
if (!snapPath && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(() => {
    setFetch(net.fetch);
    config = loadConfig();
    if (snapPath) applySnapOverrides();
    cache = { reddit: {}, youtube: {}, outlets: {}, trends: {}, chan: {}, ...readJson(userFile('cache.json'), {}) };
    loadShown();
    // Snap runs read the history but never write it, like the config.
    if (!snapPath) {
      setInterval(saveShown, 60_000);
      app.on('before-quit', saveShown);
    }
    // Caches written before the combined feed hold one list per subreddit from its own fetch.
    for (const c of Object.values(cache.reddit)) {
      if (!c.full && !c.combined && c.items) Object.assign(c, { full: c.items, fullAt: c.fetchedAt });
    }
    createTicker();
    tray = new Tray(trayIcon());
    tray.setToolTip('News ticker');
    // The ticker has no taskbar button, so once it's off top and covered, the tray icon is the way back.
    tray.on('click', () => ticker?.moveTop());
    refreshTrayMenu();
    screen.on('display-metrics-changed', placeTicker);
    screen.on('display-added', placeTicker);
    screen.on('display-removed', placeTicker);
    redditTick();
    if (!snapPath) watchReddit();
    hnTick();
    chanTick();
    youtubeTick();
    outletsTick();
    trendsTick();
    xTick();
    if (snapPath) runSnap();
    else watchGames(() => new Set(app.getAppMetrics().map((m) => m.pid)), setGaming);
  });
  // The ticker lives in the tray; closing the sources window must not quit it.
  app.on('window-all-closed', () => {});
}
