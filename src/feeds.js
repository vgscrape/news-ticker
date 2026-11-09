// Fetching and ranking. No Electron imports: the app hands in Electron's fetch via setFetch(),
// and tools/probe.mjs does the same when it runs under Electron.
const { XMLParser } = require('fast-xml-parser');

const USER_AGENT = 'desktop-news-ticker/0.1 (personal use)';

// parseTagValue off: a post titled "1984" must stay a string.
const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', parseTagValue: false });

const SUBREDDIT_NAME = /^[A-Za-z0-9_]{2,21}$/;
const BOARD_NAME = /^[a-z0-9]{1,4}$/;

const REDDIT_HOSTS = /(^|\.)(reddit\.com|redd\.it)$/;

// 4chan ranking: replies per hour since the thread was made. Raw reply count
// favours day-old threads; the rate surfaces what people are piling into now.
// The age floor stops a 3-minute-old thread with 4 replies scoring 80/h.
const RANK_AGE_FLOOR_H = 0.5;
const RANK_MIN_REPLIES = 5;

function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function stripHtml(html) {
  return decodeEntities(
    html.replace(/<br\s*\/?>/gi, ' ').replace(/<wbr>/gi, '').replace(/<[^>]+>/g, ''),
  ).replace(/\s+/g, ' ').trim();
}

function asArray(x) {
  if (x == null) return [];
  return Array.isArray(x) ? x : [x];
}

// Reddit answers 403 to Node's built-in fetch while the same request (same URL, same honest
// User-Agent) from curl or Electron's Chromium network stack gets 200, so the app swaps in net.fetch.
let fetchImpl = globalThis.fetch;
function setFetch(fn) {
  fetchImpl = fn;
}

// Without a limit, a request that never answers (common right after the PC wakes from sleep)
// leaves its source's refresh loop waiting forever, and the ticker shows the same headlines for hours.
const REQUEST_TIMEOUT_MS = 20_000;

async function get(url, headers = {}) {
  return fetchImpl(url, {
    headers: { 'User-Agent': USER_AGENT, ...headers },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

// Reddit's JSON endpoints answer 403 without OAuth; the RSS feed does not.
// RSS carries no vote counts, so feed order (top of the past day) is the popularity signal.
// names can be several subreddits: Reddit serves r/a+b+c as one feed sorted across all of them,
// so one request (of the one-a-minute allowance) covers every subreddit.
async function fetchRedditTop(names, limit) {
  const path = names.join('+');
  const res = await get(`https://www.reddit.com/r/${path}/top/.rss?t=day&limit=${limit}`);
  if (!res.ok) {
    const err = new Error(`${names.length > 1 ? 'Reddit combined feed' : `r/${path}`}: HTTP ${res.status}`);
    // Anonymous RSS gets about one request per minute; the header says when the window resets.
    err.retryAfterS = Number(res.headers.get('x-ratelimit-reset')) || null;
    throw err;
  }
  return parseRedditFeed(await res.text(), names);
}

// Returns Map(configured name -> items in feed order). Each entry's <category term> names its
// subreddit; it's matched case-insensitively because Reddit may report a different case.
function parseRedditFeed(text, names) {
  const byLower = new Map(names.map((n) => [n.toLowerCase(), n]));
  const groups = new Map(names.map((n) => [n, []]));
  for (const e of asArray(xml.parse(text).feed?.entry)) {
    const term = String(asArray(e.category)[0]?.term ?? '');
    const name = byLower.get(term.toLowerCase()) ?? (names.length === 1 ? names[0] : null);
    if (!name) continue;
    const html = typeof e.content === 'string' ? e.content : (e.content?.['#text'] ?? '');
    // The "[link]" anchor is the submitted URL; for self posts it points back at reddit.
    const linked = html.match(/<a href="([^"]+)">\[link\]<\/a>/);
    let domain = null;
    if (linked) {
      const host = new URL(decodeEntities(linked[1])).hostname.replace(/^www\./, '');
      if (!REDDIT_HOSTS.test(host)) domain = host;
    }
    const list = groups.get(name);
    list.push({
      id: `reddit:${e.id}`,
      kind: 'reddit',
      source: `r/${name}`,
      title: decodeEntities(String(e.title)).trim(),
      url: asArray(e.link)[0].href,
      domain,
      rank: list.length + 1,
      postedAt: Date.parse(e.published),
      replies: null,
    });
  }
  return groups;
}

async function fetchSubreddit(name, limit) {
  return (await fetchRedditTop([name], limit)).get(name);
}

// ---- YouTube: every channel has a public Atom feed of its latest 15 uploads, no key needed.
// The feed is keyed by channel ID, so @handles are resolved once, when the channel is added.

const YT_HANDLE = /^@[A-Za-z0-9._-]{3,30}$/;
const YT_CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;

// Accepts @handle, a channel ID, or a youtube.com link to either. Returns {handle} | {id} | null.
function parseYoutubeRef(raw) {
  const s = String(raw).trim().replace(/^https?:\/\//, '').replace(/^(www\.|m\.)?youtube\.com\//, '');
  const handle = s.match(/^(@[^/?#]+)/)?.[1];
  if (handle && YT_HANDLE.test(handle)) return { handle };
  const id = s.match(/^(?:channel\/)?(UC[A-Za-z0-9_-]{22})(?:[/?#]|$)/)?.[1];
  if (id && YT_CHANNEL_ID.test(id)) return { id };
  return null;
}

async function resolveYoutubeChannel(ref) {
  if (ref.id) {
    const feed = await fetchYoutubeFeed(ref.id);
    return { id: ref.id, title: String(feed.feed?.title ?? ref.id), handle: null };
  }
  const res = await get(`https://www.youtube.com/${ref.handle}`);
  if (!res.ok) throw new Error(`${ref.handle}: HTTP ${res.status}`);
  const html = await res.text();
  const id = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})"/)?.[1];
  if (!id) throw new Error(`${ref.handle}: no channel found`);
  const title = html.match(/<meta property="og:title" content="([^"]*)"/)?.[1];
  return { id, title: title ? decodeEntities(title) : ref.handle, handle: ref.handle };
}

async function fetchYoutubeFeed(channelId) {
  const res = await get(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`);
  if (!res.ok) throw new Error(`YouTube ${channelId}: HTTP ${res.status}`);
  return xml.parse(await res.text());
}

// Newest first, as the feed lists them: these are news channels, so recency is the point;
// the view count is shown alongside as the popularity signal.
function parseYoutubeFeed(doc, channel, limit) {
  return asArray(doc.feed?.entry)
    .slice(0, limit)
    .map((e, i) => {
      const videoId = String(e['yt:videoId']);
      const views = Number(e['media:group']?.['media:community']?.['media:statistics']?.views);
      return {
        id: `youtube:${videoId}`,
        kind: 'youtube',
        source: channel.title,
        title: decodeEntities(String(e.title)).trim(),
        url: `https://www.youtube.com/watch?v=${videoId}`,
        domain: null,
        rank: i + 1,
        postedAt: Date.parse(e.published),
        replies: null,
        views: Number.isFinite(views) ? views : null,
      };
    });
}

async function fetchYoutube(channel, limit) {
  return parseYoutubeFeed(await fetchYoutubeFeed(channel.id), channel, limit);
}

// ---- Trending topics. Neither is X: X's trends are behind its paid API, and the sites that
// republish them forbid automated collection in their terms. These two are published for clients.

const GEO = /^[A-Z]{2}$/;

// Google's own RSS of rising searches in one country, about 10 at a time. Each topic carries
// related news articles; the first one is what the ticker opens, since a bare search term like
// "cfp" means little without the story behind it.
async function fetchGoogleTrends(geo, limit) {
  const res = await get(`https://trends.google.com/trending/rss?geo=${geo}`);
  if (!res.ok) throw new Error(`Google Trends ${geo}: HTTP ${res.status}`);
  return asArray(xml.parse(await res.text()).rss?.channel?.item)
    .slice(0, limit)
    .map((it, i) => {
      const topic = decodeEntities(String(it.title)).trim();
      const news = asArray(it['ht:news_item'])[0];
      const newsUrl = news ? String(news['ht:news_item_url'] ?? '') : '';
      return {
        id: `gtrends:${geo}:${topic.toLowerCase()}`,
        kind: 'gtrends',
        source: geo === 'US' ? 'Google Trends' : `Google Trends ${geo}`,
        title: topic,
        context: news ? decodeEntities(String(news['ht:news_item_title'])).trim() : null,
        url: /^https:\/\//.test(newsUrl) ? newsUrl : `https://www.google.com/search?q=${encodeURIComponent(topic)}`,
        domain: null,
        rank: i + 1,
        postedAt: Date.parse(it.pubDate),
        replies: null,
        searches: String(it['ht:approx_traffic'] ?? '') || null,
      };
    });
}

// Bluesky's public AppView. "unspecced" is Bluesky's label for an endpoint that may change
// without notice, so a shape change surfaces as an error on the ticker rather than bad data.
async function fetchBlueskyTrends(limit) {
  const res = await get(`https://public.api.bsky.app/xrpc/app.bsky.unspecced.getTrends?limit=25`);
  if (!res.ok) throw new Error(`Bluesky trends: HTTP ${res.status}`);
  const body = await res.json();
  if (!Array.isArray(body.trends)) throw new Error('Bluesky trends: unexpected response shape');
  return body.trends
    // "cooling" topics are on their way out; the ticker is for what's rising.
    .filter((t) => t.status !== 'cooling' && t.displayName && typeof t.link === 'string')
    .slice(0, limit)
    .map((t, i) => ({
      id: `bluesky:${t.topic}`,
      kind: 'bluesky',
      source: 'Bluesky',
      title: String(t.displayName),
      context: t.description ? String(t.description) : null,
      url: `https://bsky.app${t.link}`,
      domain: null,
      rank: i + 1,
      postedAt: Date.parse(t.startedAt),
      replies: null,
      posts: Number.isFinite(t.postCount) ? t.postCount : null,
    }));
}

// lastModified lets 4chan answer 304; its API rules ask clients to send If-Modified-Since.
async function fetchBoard(board, limit, cached) {
  const headers = cached?.lastModified ? { 'If-Modified-Since': cached.lastModified } : {};
  const res = await get(`https://a.4cdn.org/${board}/catalog.json`, headers);
  let threads;
  let lastModified;
  if (res.status === 304 && cached) {
    threads = cached.threads;
    lastModified = cached.lastModified;
  } else if (res.ok) {
    threads = (await res.json()).flatMap((p) => p.threads);
    lastModified = res.headers.get('last-modified');
  } else {
    throw new Error(`/${board}/: HTTP ${res.status}`);
  }
  return { threads, lastModified, items: rankThreads(board, threads, limit, Date.now()) };
}

function rankThreads(board, threads, limit, now) {
  return threads
    .filter((t) => !t.sticky && !t.closed && t.replies >= RANK_MIN_REPLIES)
    .map((t) => {
      const ageH = Math.max((now / 1000 - t.time) / 3600, RANK_AGE_FLOOR_H);
      return { t, rate: t.replies / ageH };
    })
    .sort((a, b) => b.rate - a.rate)
    .slice(0, limit)
    .map(({ t }, i) => ({
      id: `4chan:${board}:${t.no}`,
      kind: '4chan',
      source: `/${board}/`,
      title: t.sub ? stripHtml(t.sub) : stripHtml(t.com ?? '').slice(0, 140),
      url: `https://boards.4chan.org/${board}/thread/${t.no}`,
      domain: null,
      rank: i + 1,
      postedAt: t.time * 1000,
      replies: t.replies,
    }))
    .filter((it) => it.title.length > 0);
}

// Round-robin by rank so one chatty source can't fill the whole crawl.
function interleave(lists) {
  const out = [];
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest; i++) for (const l of lists) if (l[i]) out.push(l[i]);
  return out;
}

module.exports = {
  setFetch,
  REQUEST_TIMEOUT_MS,
  SUBREDDIT_NAME,
  BOARD_NAME,
  fetchSubreddit,
  fetchRedditTop,
  parseRedditFeed,
  parseYoutubeRef,
  resolveYoutubeChannel,
  parseYoutubeFeed,
  fetchYoutube,
  GEO,
  fetchGoogleTrends,
  fetchBlueskyTrends,
  fetchBoard,
  rankThreads,
  interleave,
  stripHtml,
};
