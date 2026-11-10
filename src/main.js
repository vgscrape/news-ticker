const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, net, screen, shell } = require('electron');
const {
  SUBREDDIT_NAME,
  BOARD_NAME,
  fetchSubreddit,
  fetchRedditTop,
  fetchBoard,
  rankThreads,
  interleave,
  setFetch,
  REQUEST_TIMEOUT_MS,
  parseYoutubeRef,
  resolveYoutubeChannel,
  fetchYoutube,
  GEO,
  fetchGoogleTrends,
  fetchBlueskyTrends,
  fetchMastodonLinks,
  fetchHackerNews,
  OUTLETS,
  parseOutletRef,
  resolveOutlet,
  fetchOutlet,
} = require('./feeds');
const THEMES = require('./themes');

const BAND_H = 32;
// Anonymous Reddit RSS allows about one request per 60 s window; 70 s leaves slack for clock skew.
const REDDIT_GAP_MS = 70_000;
const CHAN_EVERY_MS = 3 * 60_000;
const CHAN_GAP_MS = 1_100; // 4chan API rule: no more than one request per second
// Google Trends and Bluesky publish new topics every few minutes; 10 min keeps them current.
const TRENDS_EVERY_MS = 10 * 60_000;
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
  // Two US and three international newsrooms. More than a few makes one pass of the ticker long:
  // all 16 named outlets would roughly double it, to about 50 minutes at normal speed.
  outlets: ['bbc', 'npr', 'abc', 'guardian-world', 'aljazeera'].map((key) => ({ key, ...OUTLETS[key] })),
  trends: { google: true, geo: 'US', bluesky: true, mastodon: true },
  perSource: 10,
  speed: 'normal',
  theme: 'newsroom',
  formFactor: 'band',
  direction: 'crawl',
  dock: { band: 'bottom', sidebar: 'right' },
  floatPos: {},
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
let lastRedditAt = 0;
let redditTimer = null;
let chanTimer = null;
let openableUrls = new Set();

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
  fs.writeFileSync(userFile('config.json'), JSON.stringify(config, null, 2));
}

// threads are dropped: they are only needed for 304 reuse, which needs lastModified from this run anyway.
function saveCache() {
  const chan = {};
  for (const [b, c] of Object.entries(cache.chan)) chan[b] = { items: c.items, fetchedAt: c.fetchedAt };
  fs.writeFileSync(userFile('cache.json'), JSON.stringify({ reddit: cache.reddit, hn: cache.hn, youtube: cache.youtube, outlets: cache.outlets, trends: cache.trends, chan }));
}

// ---- What you've already seen. The renderer reports each headline as it comes on screen; that
// history (kept 2 days, saved across restarts) decides the order after a reopen: headlines you
// haven't seen go first, so reopening doesn't replay the same top posts.
const SHOWN_KEEP_MS = 48 * 3600_000;
const SEEN_RECENTLY_MS = 6 * 3600_000; // after this, a headline counts as unseen again for ordering
let shown = new Map(); // id -> last time it came on screen
let shownDirty = false;

function loadShown() {
  const cutoff = Date.now() - SHOWN_KEEP_MS;
  shown = new Map(Object.entries(readJson(userFile('shown.json'), {})).filter(([, t]) => t > cutoff));
}

function saveShown() {
  if (!shownDirty) return;
  const cutoff = Date.now() - SHOWN_KEEP_MS;
  for (const [id, t] of shown) if (t < cutoff) shown.delete(id);
  fs.writeFileSync(userFile('shown.json'), JSON.stringify(Object.fromEntries(shown)));
  shownDirty = false;
}

// Stable within each group: unseen keep the source's own rank order; seen ones go last,
// longest-ago first. `unseen` (the marker) is only set for sources you've watched before, so a
// first launch or a newly added source doesn't mark everything.
function orderBySeen(items) {
  const now = Date.now();
  const watched = items.some((it) => shown.has(it.id));
  const fresh = [];
  const seen = [];
  for (const it of items) {
    const at = shown.get(it.id);
    const tagged = { ...it, unseen: watched && at === undefined };
    if (at === undefined || now - at > SEEN_RECENTLY_MS) fresh.push(tagged);
    else seen.push(tagged);
  }
  seen.sort((a, b) => shown.get(a.id) - shown.get(b.id));
  return [...fresh, ...seen];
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
  for (const k of trendKeys()) groups.push({ label: TREND_LABELS[k], at: cache.trends[k]?.fetchedAt ?? 0 });
  for (const b of config.boards) groups.push({ label: `/${b}/`, at: cache.chan[b]?.fetchedAt ?? 0 });
  // Never-fetched sources are reported as "waiting", not stale.
  return groups
    .filter((g) => g.at > 0 && now - g.at > STALE_AFTER_MS)
    .sort((a, b) => a.at - b.at)
    .map((g) => ({ label: g.label, ageMin: Math.round((now - g.at) / 60_000) }));
}

function publish({ restart = false } = {}) {
  const hn = config.hackerNews ? [cache.hn] : [];
  const lists = [
    ...config.subreddits.map((s) => cache.reddit[s]?.items ?? []),
    ...hn.map((c) => c?.items ?? []),
    ...config.youtube.map((c) => cache.youtube[c.id]?.items ?? []),
    ...config.outlets.map((o) => cache.outlets[o.url]?.items ?? []),
    ...trendKeys().map((k) => cache.trends[k]?.items ?? []),
    ...config.boards.map((b) => cache.chan[b]?.items ?? []),
  ].map(orderBySeen);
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
  const items = interleave(lists).filter((it) => !only || only.has(it.kind));
  // The renderer may only open what's on the ticker right now (see the 'open' handler).
  openableUrls = new Set(items.map((it) => it.url));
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

async function redditTick() {
  const subs = config.subreddits;
  if (subs.length === 0) return scheduleReddit(REDDIT_GAP_MS);
  const target = combinedNext || subs.length === 1 ? null : topUpTarget();
  combinedNext = !combinedNext;
  const errKey = target ? `r/${target}` : 'Reddit combined feed';
  let wait = REDDIT_GAP_MS;
  lastRedditAt = Date.now();
  try {
    if (target) {
      const items = await deadline(fetchSubreddit(target, config.perSource), `r/${target}`);
      cache.reddit[target] = { ...cache.reddit[target], full: items, fullAt: Date.now() };
      mergeReddit(target);
    } else {
      const groups = await deadline(fetchRedditTop(subs, COMBINED_LIMIT), 'Reddit combined feed');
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
    if (e.retryAfterS) wait = Math.max(wait, (e.retryAfterS + 2) * 1000);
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
  return keys;
}

function fetchTrend(key) {
  if (key === 'bluesky') return fetchBlueskyTrends(config.perSource);
  if (key === 'mastodon') return fetchMastodonLinks(config.perSource);
  return fetchGoogleTrends(config.trends.geo, config.perSource);
}

// Refresh now: everything except Reddit fetches immediately; Reddit goes as soon as its
// one-a-minute window allows, as a combined request so every subreddit updates together.
async function refreshNow() {
  combinedNext = true;
  scheduleReddit(lastRedditAt + REDDIT_GAP_MS - Date.now());
  await Promise.all([hnTick(), youtubeTick(), outletsTick(), trendsTick(), chanTick()]);
  publish({ restart: true });
}

// Each outlet is a different site, so there is no shared rate limit to space requests for.
let outletsTimer = null;
async function outletsTick() {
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
  clearTimeout(trendsTimer);
  for (const k of trendKeys()) {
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

let youtubeTimer = null;
async function youtubeTick() {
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
    alwaysOnTop: true,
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
  // Sized to the form's content (907 px with every field, measured by npm run snap, which flags
  // an overflow). On a screen shorter than that the form scrolls.
  const wa = screen.getPrimaryDisplay().workArea;
  sourcesWin = new BrowserWindow({
    width: 440,
    height: Math.min(930, wa.height),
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

function buildMenu() {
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
  knownOutlets: Object.keys(OUTLETS),
  trends: config.trends,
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
  };
  const hackerNews = Boolean(input.hackerNews);
  if (!GEO.test(geo)) problems.push('Country must be a two-letter code, like US or GB');
  const anyToggle = trends.google || trends.bluesky || trends.mastodon || hackerNews;
  const listed = subs.ok.length + boards.ok.length + channels.ok.length + outlets.ok.length;
  if (listed === 0 && !anyToggle) problems.push('Add at least one source');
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
  // Only links the ticker itself is showing: a Google Trends topic opens its news article, which can be
  // on any site, so a fixed host list no longer fits. The page can't make the app open anything else.
  if (u.protocol === 'https:' && openableUrls.has(url)) shell.openExternal(u.href);
});

ipcMain.on('shown', (_e, id) => {
  if (typeof id !== 'string' || id.length > 200) return;
  shown.set(id, Date.now());
  shownDirty = true;
});

ipcMain.on('menu', () => {
  if (ticker) buildMenu().popup({ window: ticker });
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

// npm run snap [-- --form=widget --dir=roll --theme=phosphor --speed=superfast --only=youtube,bluesky --sheet]
// --sheet captures every theme into one image; without it, one capture plus a sources-window check.
async function runSnap() {
  const started = Date.now();
  // Wait for every source (not just the first) so captures show all tag kinds; give up after 2 min.
  const ready = (p) => p.items.length > 0 && p.waiting.length === 0;
  while (!ready(publish()) && Date.now() - started < 120_000) await sleep(500);
  const p = publish();
  console.log(`items=${p.items.length} waiting=${p.waiting.join(',') || '-'} errors=${JSON.stringify(p.errors)}`);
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
    // The body, not scrollHeight: scrollHeight never reads less than the window, hiding the spare room.
    '({ content: Math.ceil(document.body.getBoundingClientRect().height), window: innerHeight })',
  );
  console.log(`sources form: ${fit.content}px in a ${fit.window}px window${fit.content > fit.window ? ' (OVERFLOWS)' : ''}`);
  const rejected = await sourcesWin.webContents.executeJavaScript(
    `window.ticker.getSources().then((c) => window.ticker.saveSources({ subreddits: 'r/ok_sub not-a-sub!', youtube: 'Reuters @AssociatedPress', boards: '/g/ toolong', perSource: 99 }).then((res) => ({ loaded: c, res })))`,
  );
  console.log(`sources: ${JSON.stringify(rejected)}`);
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
    refreshTrayMenu();
    screen.on('display-metrics-changed', placeTicker);
    screen.on('display-added', placeTicker);
    screen.on('display-removed', placeTicker);
    redditTick();
    hnTick();
    chanTick();
    youtubeTick();
    outletsTick();
    trendsTick();
    if (snapPath) runSnap();
  });
  // The ticker lives in the tray; closing the sources window must not quit it.
  app.on('window-all-closed', () => {});
}
