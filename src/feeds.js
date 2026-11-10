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

// ---- Hacker News: the official API (hacker-news.firebaseio.com) lists the front page in HN's own
// order, which already weighs points against age, so it surfaces what's rising now rather than
// the day's biggest. Each story is a separate request; the API states no rate limit.

const HN_ITEM_PAGE = 'https://news.ycombinator.com/item?id=';
const HN_HOST = /(^|\.)ycombinator\.com$/;
// YC job ads sit in the front-page list (about one per 30) and are dropped, so a few extra are fetched.
const HN_SPARE = 3;

async function fetchHackerNews(limit) {
  const res = await get('https://hacker-news.firebaseio.com/v0/topstories.json');
  if (!res.ok) throw new Error(`Hacker News: HTTP ${res.status}`);
  const ids = (await res.json()).slice(0, limit + HN_SPARE);
  const stories = await Promise.all(ids.map(async (id) => {
    const r = await get(`https://hacker-news.firebaseio.com/v0/item/${id}.json`);
    if (!r.ok) throw new Error(`Hacker News item ${id}: HTTP ${r.status}`);
    return r.json();
  }));
  return parseHnStories(stories, limit);
}

// Like Reddit, a story opens its discussion page, which links the article at the top; the
// article's site is shown alongside. Text posts (Ask HN, some Show HN) have no url.
function parseHnStories(stories, limit) {
  return stories
    .filter((s) => s && s.type === 'story' && !s.dead && !s.deleted && s.title)
    .slice(0, limit)
    .map((s, i) => {
      const host = s.url ? new URL(s.url).hostname.replace(/^www\./, '') : null;
      return {
        id: `hn:${s.id}`,
        kind: 'hn',
        source: 'Hacker News',
        title: String(s.title).trim(),
        url: `${HN_ITEM_PAGE}${s.id}`,
        domain: host && !HN_HOST.test(host) ? host : null,
        rank: i + 1,
        postedAt: s.time * 1000,
        replies: s.descendants ?? 0,
        points: s.score,
      };
    });
}

// ---- Mastodon trending links: news articles ranked by how much they're being shared. Trends are
// per server; mastodon.social is the largest, so its list is the broadest signal. Its API caps the
// list at 20.
const MASTODON_SERVER = 'mastodon.social';
const MASTODON_MAX = 20;

async function fetchMastodonLinks(limit) {
  const res = await get(`https://${MASTODON_SERVER}/api/v1/trends/links?limit=${Math.min(limit, MASTODON_MAX)}`);
  if (!res.ok) throw new Error(`Mastodon trends: HTTP ${res.status}`);
  const body = await res.json();
  if (!Array.isArray(body)) throw new Error('Mastodon trends: unexpected response shape');
  return parseMastodonLinks(body, limit);
}

// history is one entry per day, newest first, with counts as strings. Today plus yesterday is the
// window Mastodon's own trend pages count over. published_at is the article's date, and may be missing.
// Plain-http links are dropped: the ticker only opens https (see the 'open' handler in main.js).
function parseMastodonLinks(links, limit) {
  return links
    .filter((l) => typeof l.url === 'string' && /^https:\/\//.test(l.url) && l.title)
    .slice(0, limit)
    .map((l, i) => {
      const posted = Date.parse(l.published_at);
      return {
        id: `mastodon:${l.url}`,
        kind: 'mastodon',
        source: 'Mastodon',
        title: decodeEntities(String(l.title)).trim(),
        url: l.url,
        domain: new URL(l.url).hostname.replace(/^www\./, ''),
        rank: i + 1,
        postedAt: Number.isFinite(posted) ? posted : null,
        replies: null,
        posts: asArray(l.history).slice(0, 2).reduce((n, d) => n + Number(d.uses), 0),
      };
    });
}

// ---- News sites: outlets' own RSS or Atom feeds. The named ones were checked on 10 Nov 2026: each
// had a headline under 2 hours old (ProPublica: 8 h) and its first article opened as reader-view
// text. CNN's RSS is left out (newest item about 3½ years old) and AP has no public feed.
const OUTLETS = {
  bbc: { title: 'BBC News', url: 'https://feeds.bbci.co.uk/news/rss.xml' },
  'bbc-world': { title: 'BBC World', url: 'https://feeds.bbci.co.uk/news/world/rss.xml' },
  'guardian-world': { title: 'Guardian World', url: 'https://www.theguardian.com/world/rss' },
  'guardian-us': { title: 'Guardian US', url: 'https://www.theguardian.com/us-news/rss' },
  nyt: { title: 'New York Times', url: 'https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml' },
  // Ranked by today's readers, not by date, so its articles' own ages don't matter: on 10 Nov 2026,
  // 7 of its 8 were over 2 days old and would have been dropped by the age cutoff below.
  'nyt-most-viewed': { title: 'NYT Most Viewed', url: 'https://rss.nytimes.com/services/xml/rss/nyt/MostViewed.xml', byViews: true },
  abc: { title: 'ABC News', url: 'https://abcnews.go.com/abcnews/topstories' },
  cbs: { title: 'CBS News', url: 'https://www.cbsnews.com/latest/rss/main' },
  npr: { title: 'NPR', url: 'https://feeds.npr.org/1001/rss.xml' },
  aljazeera: { title: 'Al Jazeera', url: 'https://www.aljazeera.com/xml/rss/all.xml' },
  politico: { title: 'Politico', url: 'https://rss.politico.com/politics-news.xml' },
  nbc: { title: 'NBC News', url: 'https://feeds.nbcnews.com/nbcnews/public/news' },
  techmeme: { title: 'Techmeme', url: 'https://www.techmeme.com/feed.xml' },
  verge: { title: 'The Verge', url: 'https://www.theverge.com/rss/index.xml' },
  ars: { title: 'Ars Technica', url: 'https://feeds.arstechnica.com/arstechnica/index' },
  propublica: { title: 'ProPublica', url: 'https://www.propublica.org/feeds/propublica/main' },
};

// Feed order is kept, not re-sorted by time: BBC, NYT, ABC and the Guardian list stories in their
// own editorial order (checked 10 Nov 2026), which says more about importance than publish time.
// Some feeds keep days-old stories near the top (the Guardian's world feed had 15 of 45 over 2 days
// old), so those are dropped: 2 days is also how long the ticker remembers what you've seen.
const OUTLET_MAX_AGE_MS = 48 * 3600_000;

// Accepts a name from OUTLETS or an http(s) feed link. Returns {key} | {url} | null.
function parseOutletRef(raw) {
  const s = String(raw).trim();
  if (OUTLETS[s.toLowerCase()]) return { key: s.toLowerCase() };
  if (!URL.canParse(s)) return null;
  const u = new URL(s);
  return u.protocol === 'https:' || u.protocol === 'http:' ? { url: u.href } : null;
}

const textOf = (v) => String((typeof v === 'object' && v !== null ? v['#text'] : v) ?? '');

// RSS 2.0, Atom and RSS 1.0 (RDF) name the same parts differently.
function feedDoc(text) {
  const doc = xml.parse(text);
  if (doc.rss) {
    return {
      title: textOf(doc.rss.channel?.title),
      entries: asArray(doc.rss.channel?.item).map((i) => ({ title: textOf(i.title), link: textOf(i.link), date: i.pubDate ?? i['dc:date'] })),
    };
  }
  if (doc.feed) {
    return {
      title: textOf(doc.feed.title),
      entries: asArray(doc.feed.entry).map((e) => {
        const links = asArray(e.link);
        const link = (links.find((l) => !l.rel || l.rel === 'alternate') ?? links[0])?.href;
        return { title: textOf(e.title), link: String(link ?? ''), date: e.published ?? e.updated };
      }),
    };
  }
  if (doc['rdf:RDF']) {
    const rdf = doc['rdf:RDF'];
    return {
      title: textOf(rdf.channel?.title),
      entries: asArray(rdf.item).map((i) => ({ title: textOf(i.title), link: textOf(i.link), date: i['dc:date'] })),
    };
  }
  throw new Error('not an RSS or Atom feed');
}

async function getFeed(url, label) {
  const res = await get(url);
  if (!res.ok) throw new Error(`${label}: HTTP ${res.status}`);
  try {
    return feedDoc(await res.text());
  } catch (e) {
    throw new Error(`${label}: ${e.message}`);
  }
}

// A named outlet needs no lookup. A pasted link is fetched once, to check it is a feed with
// headlines and to take its name for the tag.
async function resolveOutlet(ref) {
  if (ref.key) return { key: ref.key, ...OUTLETS[ref.key] };
  const feed = await getFeed(ref.url, ref.url);
  if (feed.entries.length === 0) throw new Error(`${ref.url}: the feed has no headlines`);
  const title = decodeEntities(feed.title).replace(/\s+/g, ' ').trim() || new URL(ref.url).hostname.replace(/^www\./, '');
  return { key: null, url: ref.url, title };
}

async function fetchOutlet(outlet, limit) {
  return parseOutletFeed((await getFeed(outlet.url, outlet.title)).entries, outlet, limit, Date.now());
}

// Links must be https because that is all the ticker opens (see the 'open' handler in main.js).
// Exact repeats are dropped: NBC's feed listed one headline twice on 10 Nov 2026.
function parseOutletFeed(entries, outlet, limit, now) {
  const seen = new Set();
  const items = [];
  for (const e of entries) {
    const title = decodeEntities(e.title).replace(/\s+/g, ' ').trim();
    const posted = Date.parse(e.date);
    const key = title.toLowerCase();
    if (!title || !/^https:\/\//.test(e.link) || seen.has(key) || seen.has(e.link)) continue;
    if (!outlet.byViews && Number.isFinite(posted) && now - posted > OUTLET_MAX_AGE_MS) continue;
    seen.add(key);
    seen.add(e.link);
    items.push({
      id: `outlet:${e.link}`,
      kind: 'outlet',
      source: outlet.title,
      title,
      url: e.link,
      domain: null,
      rank: items.length + 1,
      postedAt: Number.isFinite(posted) ? posted : null,
      replies: null,
    });
    if (items.length === limit) break;
  }
  return items;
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
  fetchHackerNews,
  parseHnStories,
  fetchMastodonLinks,
  parseMastodonLinks,
  OUTLETS,
  parseOutletRef,
  feedDoc,
  resolveOutlet,
  fetchOutlet,
  parseOutletFeed,
  fetchBoard,
  rankThreads,
  interleave,
  stripHtml,
};
