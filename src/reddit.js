// Reads a subreddit listing from Reddit's own web page, in a window that's never shown. Reddit ended
// its RSS feeds in Nov 2026, its JSON needs OAuth, and a plain request for the page gets a
// script-only bot check that a real browser passes on its own. So this is a browser, like Pinframe's
// hidden Pinterest page.
// One subreddit gets Reddit's current page (<shreddit-post> elements, with a text post's body);
// several (r/a+b+c) get the older layout (.thing rows, 100 to a page, no bodies). Both are read.
const { BrowserWindow, session } = require('electron');
const { redditItems } = require('./feeds');

// The bot check's answer is a cookie; a persistent session keeps it, so later reads skip the check.
const PARTITION = 'persist:reddit';
const VIEW = [1280, 1600];
// Loads take 1.5 s with the cookie and about 11 s for the first check (measured 18 Nov 2026).
const READ_TIMEOUT_MS = 30_000;

let sessionReady = false;
function redditSession() {
  const ses = session.fromPartition(PARTITION);
  if (!sessionReady) {
    // Only the listing's markup is read: pictures, video and fonts are never drawn, so skip them.
    ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: ['image', 'media', 'font'].includes(d.resourceType) }));
    sessionReady = true;
  }
  return ses;
}

// Runs in the page. Returns { posts } once the listing is there, { failure } for a page that will
// never have one, or null while it's still loading.
const READ_PAGE = `(() => {
  const text = document.body?.innerText ?? '';
  if (/blocked by network security/i.test(text)) return { failure: 'Reddit blocked the request' };
  if (location.pathname.startsWith('/login')) return { failure: 'Reddit asked to log in' };
  const rows = [...document.querySelectorAll('#siteTable > .thing.link:not(.promoted)')];
  if (rows.length) return { posts: rows.map((t) => ({
    id: t.dataset.fullname,
    title: t.querySelector('a.title')?.textContent ?? '',
    sub: t.dataset.subreddit,
    permalink: t.dataset.permalink,
    url: t.dataset.url,
    createdMs: Number(t.dataset.timestamp),
    isSelf: t.classList.contains('self'),
    isImage: /^https:\\/\\/i\\.redd\\.it\\//.test(t.dataset.url ?? ''),
    bodyHtml: null,
  })) };
  const cards = [...document.querySelectorAll('shreddit-post')];
  if (cards.length) return { posts: cards.map((p) => ({
    id: p.id,
    title: p.getAttribute('post-title') ?? '',
    sub: (p.getAttribute('subreddit-prefixed-name') ?? '').replace(/^r\\//, ''),
    permalink: p.getAttribute('permalink'),
    url: p.getAttribute('content-href'),
    createdMs: Date.parse(p.getAttribute('created-timestamp')),
    isSelf: p.getAttribute('post-type') === 'text',
    isImage: p.getAttribute('post-type') === 'image',
    // '' rather than null: this layout does carry bodies, so a missing one is a title-only post.
    bodyHtml: p.querySelector('[slot="text-body"]')?.innerHTML ?? '',
  })) };
  return null;
})()`;
// The current page draws 3 posts and adds more as it's scrolled.
const SCROLL = 'window.scrollTo(0, document.body.scrollHeight)';
// Polls without a new post before a scrolled page counts as finished: the subreddit has no more today.
const SETTLED_POLLS = 4;

// Top posts of the past day for one or more subreddits: Map(name -> items), as redditItems returns.
async function readRedditTop(names, limit) {
  const label = names.length > 1 ? 'Reddit combined list' : `r/${names[0]}`;
  const win = new BrowserWindow({
    show: false,
    width: VIEW[0],
    height: VIEW[1],
    webPreferences: { session: redditSession(), offscreen: true, sandbox: true, contextIsolation: true },
  });
  const wc = win.webContents;
  wc.setAudioMuted(true);
  // Nothing watches these frames; a few a second keeps the page's scripts running.
  wc.setFrameRate(5);
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  try {
    // loadURL can reject on the bot check's own redirect; the page read below decides.
    await wc.loadURL(`https://www.reddit.com/r/${names.join('+')}/top/?t=day&limit=${limit}`).catch(() => {});
    let last = null;
    let still = 0;
    for (const t0 = Date.now(); Date.now() - t0 < READ_TIMEOUT_MS; await new Promise((r) => setTimeout(r, 500))) {
      const got = await wc.executeJavaScript(READ_PAGE).catch(() => null);
      if (got?.failure) throw new Error(`${label}: ${got.failure}`);
      if (!got?.posts) continue;
      still = last && got.posts.length === last.length ? still + 1 : 0;
      last = got.posts;
      if (last.length >= limit || still >= SETTLED_POLLS) break;
      await wc.executeJavaScript(SCROLL).catch(() => {});
    }
    if (!last) throw new Error(`${label}: no posts on the page in ${READ_TIMEOUT_MS / 1000} s`);
    return redditItems(last.slice(0, limit), names);
  } finally {
    // Closed after every read: an open Reddit tab keeps running its scripts and holding memory.
    win.destroy();
  }
}

module.exports = { readRedditTop };
