// Fetching and ranking. No Electron imports: the app hands in Electron's fetch via setFetch(),
// and tools/probe.mjs does the same when it runs under Electron.
const { XMLParser } = require('fast-xml-parser');

const USER_AGENT = 'desktop-news-ticker/0.1 (personal use)';

// parseTagValue off: a post titled "1984" must stay a string.
const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', parseTagValue: false });

const SUBREDDIT_NAME = /^[A-Za-z0-9_]{2,21}$/;
const BOARD_NAME = /^[a-z0-9]{1,4}$/;

const REDDIT_HOSTS = /(^|\.)(reddit\.com|redd\.it)$/;

// 4chan ranking: replies per hour lately (see rankThreads). Replies per hour since the thread was
// made favoured week-old general threads on slow boards: on /news/ on 10 Nov 2026, 143 of 150
// threads were over 4 days old and its top 10 included one with no reply for 13 days.
// The floor stops 5 replies in the last minute scoring 300/h.
const RANK_SPAN_FLOOR_H = 0.5;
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

// ---- Text the hover panel can show without another request. A feed's own HTML becomes plain
// paragraphs: block tags and line breaks split it, then each piece is stripped to text. The panel
// only ever sets text, so nothing from a feed is rendered as HTML.
// 6000 characters is a long Reddit post or about 3 minutes of reading; the item is kept in
// cache.json, so the cap also bounds that file.
const PREVIEW_MAX_CHARS = 6000;
const BLOCK_TAG = /<\/?(?:p|li|h[1-6]|blockquote|pre|div|tr|table|ul|ol)\b[^>]*>|<br\s*\/?>/gi;

function paragraphs(html, maxChars = PREVIEW_MAX_CHARS) {
  const out = [];
  let used = 0;
  for (const piece of String(html).split(BLOCK_TAG)) {
    const text = stripHtml(piece);
    if (!text) continue;
    if (used + text.length > maxChars) {
      out.push(`${text.slice(0, Math.max(0, maxChars - used)).trimEnd()}…`);
      break;
    }
    out.push(text);
    used += text.length;
  }
  return out;
}

// A picture's address from a feed, kept only if it is https, the only scheme the panel's page
// policy loads images from. Feeds escape '&' in attributes; decoding twice is harmless.
function httpsImage(raw, base) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(decodeEntities(raw.trim()), base);
    return u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

// A feed's one-line description, used in the panel when the article itself can't be fetched.
const SUMMARY_MAX_CHARS = 600;
const summaryOf = (html) => {
  const text = stripHtml(String(html ?? ''));
  return text ? text.slice(0, SUMMARY_MAX_CHARS) : null;
};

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
      // A crosspost's link is a path on reddit (/r/MMORPG/comments/...). Read without a base it
      // threw, which failed the whole combined feed and left Reddit 20 h old (15 Nov 2026).
      linked[1] = new URL(decodeEntities(linked[1]), 'https://www.reddit.com').href;
      const host = new URL(linked[1]).hostname.replace(/^www\./, '');
      if (!REDDIT_HOSTS.test(host)) domain = host;
    }
    // A text post's body sits between Reddit's SC_OFF/SC_ON markers (checked 10 Nov 2026).
    const body = html.match(/<div class="md">([\s\S]*?)<\/div>\s*<!-- SC_ON -->/)?.[1];
    const list = groups.get(name);
    list.push({
      id: `reddit:${e.id}`,
      kind: 'reddit',
      source: `r/${name}`,
      title: decodeEntities(String(e.title)).trim(),
      url: asArray(e.link)[0].href,
      domain,
      // The submitted article, for the hover panel; the headline itself opens the discussion.
      link: domain ? decodeEntities(linked[1]) : null,
      rank: list.length + 1,
      postedAt: Date.parse(e.published),
      replies: null,
      // The picture is the one Reddit shows with the post, 640 px wide: the image itself for an
      // image post, the article's picture for a link (checked 11 Nov 2026).
      preview: { paragraphs: body ? paragraphs(body) : null, image: httpsImage(e['media:thumbnail']?.url) },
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
      // Plain text with newlines; turned into breaks so it splits like the HTML sources.
      const description = textOf(e['media:group']?.['media:description']);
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
        // The feed's thumbnail is 480×360 with black bars above and below a 16:9 video; the panel crops them.
        preview: {
          paragraphs: description ? paragraphs(description.replace(/\n/g, '<br>')) : null,
          image: httpsImage(e['media:group']?.['media:thumbnail']?.url),
        },
      };
    });
}

async function fetchYoutube(channel, limit) {
  return parseYoutubeFeed(await fetchYoutubeFeed(channel.id), channel, limit);
}

// ---- Trending topics. Google's and Bluesky's are free and published for clients; X's (below) only
// come through its paid API.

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
      const newsItems = asArray(it['ht:news_item']);
      const news = newsItems[0];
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
        // The panel lists the topic's related headlines (up to 3 in the feed), then the first one's text.
        preview: {
          related: newsItems.slice(0, 3).map((n) => ({
            title: decodeEntities(String(n['ht:news_item_title'] ?? '')).trim(),
            source: decodeEntities(String(n['ht:news_item_source'] ?? '')).trim(),
          })).filter((n) => n.title),
        },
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
      // The trend's page is a feed generator (/profile/{did}/feed/{rkey}); the hover panel reads its
      // top posts through getFeed, which takes the same feed as an at:// address.
      feed: blueskyFeedUri(t.link),
    }));
}

function blueskyFeedUri(link) {
  const m = link.match(/^\/profile\/([^/]+)\/feed\/([^/]+)$/);
  return m ? `at://${m[1]}/app.bsky.feed.generator/${m[2]}` : null;
}

// X's trends come only from its own API, which bills the caller's developer account per request,
// so the user supplies their own app Bearer Token. The free sites that republish X's trends copy
// that same API, and getdaytrends' terms forbid automated extraction (checked 10 Nov 2026).
// X names places by Yahoo WOEID; these three are the countries its trends docs list. Any other
// country code gets the worldwide list.
const X_WOEID = { US: 23424977, GB: 23424975, JP: 23424856 };
const X_WORLDWIDE = 1;
const xWoeid = (geo) => X_WOEID[geo] ?? X_WORLDWIDE;
const xLabel = (geo) => (geo === 'US' ? 'X' : X_WOEID[geo] ? `X ${geo}` : 'X worldwide');

async function fetchXTrends(token, geo, limit) {
  const res = await get(
    `https://api.x.com/2/trends/by/woeid/${xWoeid(geo)}?max_trends=${Math.min(limit, 50)}&trend.fields=trend_name,tweet_count`,
    { Authorization: `Bearer ${token}` },
  );
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`X trends: HTTP ${res.status}, not JSON`);
  }
  // Errors come as problem+json ({title, detail}) or as {code, message}; X's own wording says
  // which it is (a refused key, credits run out), so it goes on the ticker as given.
  if (!res.ok) throw new Error(`X trends: HTTP ${res.status} ${body.detail ?? body.title ?? body.message ?? ''}`.trim());
  if (!Array.isArray(body.data)) throw new Error('X trends: unexpected response shape');
  return parseXTrends(body.data, geo, limit);
}

// X gives no start time for a trend, so there's no age to show; tweet_count is missing on some.
function parseXTrends(trends, geo, limit) {
  const woeid = xWoeid(geo);
  return trends
    .filter((t) => typeof t.trend_name === 'string' && t.trend_name.trim())
    .slice(0, limit)
    .map((t, i) => {
      const name = t.trend_name.trim();
      return {
        id: `x:${woeid}:${name.toLowerCase()}`,
        kind: 'x',
        source: xLabel(geo),
        title: name,
        context: null,
        url: `https://x.com/search?q=${encodeURIComponent(name)}`,
        domain: null,
        rank: i + 1,
        postedAt: null,
        replies: null,
        posts: Number.isFinite(t.tweet_count) ? t.tweet_count : null,
      };
    });
}

// ---- Hacker News: the official API (hacker-news.firebaseio.com) lists the front page in HN's own
// order, which already weighs points against age, so it surfaces what's rising now rather than
// the day's biggest. Each story is a separate request; the API states no rate limit.

const HN_ITEM_PAGE = 'https://news.ycombinator.com/item?id=';
const HN_HOST = /(^|\.)ycombinator\.com$/;
// YC job ads sit in the front-page list (about one per 30) and are dropped, so a few extra are fetched.
const HN_SPARE = 3;
// The hover panel shows this many; each is one more request to HN's API, made only when it opens.
const HN_TOP_COMMENTS = 3;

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
        // The linked article, for the hover panel; the headline itself opens the discussion.
        link: host && !HN_HOST.test(host) ? s.url : null,
        rank: i + 1,
        postedAt: s.time * 1000,
        replies: s.descendants ?? 0,
        points: s.score,
        // Ask HN and some Show HN posts carry their own text.
        preview: s.text ? { paragraphs: paragraphs(s.text) } : null,
        // kids is in HN's own display order, so the first few are the top comments.
        kids: (s.kids ?? []).slice(0, HN_TOP_COMMENTS),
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
        // The link card's picture, as Mastodon cached it from the article's page.
        preview: { summary: summaryOf(l.description), image: httpsImage(l.image) },
      };
    });
}

// ---- News sites: outlets' own RSS or Atom feeds. The named ones were checked on 10 Nov 2026: each
// had a headline under 3 hours old (ProPublica: 8 h, GamesIndustry.biz: 5 h) and its first article
// opened as reader-view text. Left out: CNN's RSS (newest item about 3½ years old), AP (no public
// feed), Videocardz (answers 403) and Tom's Hardware (reader view kept under 600 characters of an
// article). Grouped so the sources window can list the names by subject.
const OUTLET_GROUPS = {
  News: {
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
    nbc: { title: 'NBC News', url: 'https://feeds.nbcnews.com/nbcnews/public/news' },
    npr: { title: 'NPR', url: 'https://feeds.npr.org/1001/rss.xml' },
    aljazeera: { title: 'Al Jazeera', url: 'https://www.aljazeera.com/xml/rss/all.xml' },
    politico: { title: 'Politico', url: 'https://rss.politico.com/politics-news.xml' },
    propublica: { title: 'ProPublica', url: 'https://www.propublica.org/feeds/propublica/main' },
  },
  Tech: {
    techmeme: { title: 'Techmeme', url: 'https://www.techmeme.com/feed.xml' },
    verge: { title: 'The Verge', url: 'https://www.theverge.com/rss/index.xml' },
    ars: { title: 'Ars Technica', url: 'https://feeds.arstechnica.com/arstechnica/index' },
    wired: { title: 'Wired', url: 'https://www.wired.com/feed/rss' },
    engadget: { title: 'Engadget', url: 'https://www.engadget.com/rss.xml' },
    techcrunch: { title: 'TechCrunch', url: 'https://techcrunch.com/feed/' },
    '9to5mac': { title: '9to5Mac', url: 'https://9to5mac.com/feed/' },
    tomsguide: { title: "Tom's Guide", url: 'https://www.tomsguide.com/feeds/all' },
    techpowerup: { title: 'TechPowerUp', url: 'https://www.techpowerup.com/rss/news' },
  },
  Games: {
    pcgamer: { title: 'PC Gamer', url: 'https://www.pcgamer.com/rss/' },
    rps: { title: 'Rock Paper Shotgun', url: 'https://www.rockpapershotgun.com/feed' },
    pcgamesn: { title: 'PCGamesN', url: 'https://www.pcgamesn.com/mainrss.xml' },
    eurogamer: { title: 'Eurogamer', url: 'https://www.eurogamer.net/feed' },
    ign: { title: 'IGN', url: 'https://feeds.feedburner.com/ign/all' },
    gamespot: { title: 'GameSpot', url: 'https://www.gamespot.com/feeds/mashup/' },
    polygon: { title: 'Polygon', url: 'https://www.polygon.com/rss/index.xml' },
    kotaku: { title: 'Kotaku', url: 'https://kotaku.com/rss' },
    vgc: { title: 'VGC', url: 'https://www.videogameschronicle.com/feed/' },
    gamesindustry: { title: 'GamesIndustry.biz', url: 'https://www.gamesindustry.biz/feed' },
    gematsu: { title: 'Gematsu', url: 'https://www.gematsu.com/feed' },
    nintendolife: { title: 'Nintendo Life', url: 'https://www.nintendolife.com/feeds/latest' },
  },
};
const OUTLETS = Object.assign({}, ...Object.values(OUTLET_GROUPS));

// The ticker is for today: headlines over a day old are left out everywhere (main.js applies it to
// every source but trends). On 10 Nov 2026 the cache held Reddit posts up to 52 h old and 4chan
// threads up to 17 days old. Feeds that are cut here can still fill their quota with fresher items.
const MAX_AGE_MS = 24 * 3600_000;

// Feed order is kept, not re-sorted by time: BBC, NYT, ABC and the Guardian list stories in their
// own editorial order (checked 10 Nov 2026), which says more about importance than publish time.
// Some feeds keep days-old stories near the top (the Guardian's world feed had 15 of 45 over 2 days
// old), so the age limit is applied before taking the first few.

// Accepts a name from OUTLETS or an http(s) feed link. Returns {key} | {url} | null.
function parseOutletRef(raw) {
  const s = String(raw).trim();
  if (OUTLETS[s.toLowerCase()]) return { key: s.toLowerCase() };
  if (!URL.canParse(s)) return null;
  const u = new URL(s);
  return u.protocol === 'https:' || u.protocol === 'http:' ? { url: u.href } : null;
}

const textOf = (v) => String((typeof v === 'object' && v !== null ? v['#text'] : v) ?? '');

const MEDIA_FILE = /\.(mp4|m4v|webm|mov|m3u8|mp3|m4a)(\?|$)/i;

// The widest picture an entry carries in media:content, media:thumbnail or an image enclosure.
// Outlets send anything from BBC's 240 px thumbnail to PC Gamer's 1920 px original (checked
// 11 Nov 2026); NPR, Al Jazeera and The Verge send none. Width is often left out, so an entry
// without one counts as narrowest and only wins when nothing gives a width.
function entryImage(e) {
  const group = e['media:group'] ?? {};
  const candidates = [
    e['media:content'], group['media:content'], e['media:thumbnail'], group['media:thumbnail'], e.enclosure,
    asArray(e.link).filter((l) => l?.rel === 'enclosure'),
  ].flatMap(asArray);
  let best = null;
  for (const c of candidates) {
    if (typeof c !== 'object' || c === null) continue;
    const raw = c.url ?? c.href;
    const isImage = c.medium ? c.medium === 'image' : c.type ? /^image\//.test(c.type) : !MEDIA_FILE.test(String(raw));
    const url = isImage ? httpsImage(raw) : null;
    const width = Number(c.width) || 0;
    if (url && (!best || width > best.width)) best = { url, width };
  }
  return best?.url ?? null;
}

// RSS 2.0, Atom and RSS 1.0 (RDF) name the same parts differently.
function feedDoc(text) {
  const doc = xml.parse(text);
  if (doc.rss) {
    return {
      title: textOf(doc.rss.channel?.title),
      entries: asArray(doc.rss.channel?.item).map((i) => ({ title: textOf(i.title), link: textOf(i.link), date: i.pubDate ?? i['dc:date'], summary: textOf(i.description), image: entryImage(i) })),
    };
  }
  if (doc.feed) {
    return {
      title: textOf(doc.feed.title),
      entries: asArray(doc.feed.entry).map((e) => {
        const links = asArray(e.link);
        const link = (links.find((l) => !l.rel || l.rel === 'alternate') ?? links[0])?.href;
        return { title: textOf(e.title), link: String(link ?? ''), date: e.published ?? e.updated, summary: textOf(e.summary ?? e.content), image: entryImage(e) };
      }),
    };
  }
  if (doc['rdf:RDF']) {
    const rdf = doc['rdf:RDF'];
    return {
      title: textOf(rdf.channel?.title),
      entries: asArray(rdf.item).map((i) => ({ title: textOf(i.title), link: textOf(i.link), date: i['dc:date'], summary: textOf(i.description), image: entryImage(i) })),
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
    if (!outlet.byViews && Number.isFinite(posted) && now - posted > MAX_AGE_MS) continue;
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
      preview: { summary: summaryOf(e.summary), image: e.image ?? null },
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

// The catalog carries each thread's last 5 replies with their times, so the rate is those replies
// over the time since the oldest of them: how fast the thread is moving now. A thread with no reply
// in the last day is left out, however old the thread itself is.
function rankThreads(board, threads, limit, now) {
  return threads
    .filter((t) => !t.sticky && !t.closed && t.replies >= RANK_MIN_REPLIES && t.last_replies?.length)
    .map((t) => {
      const times = t.last_replies.map((r) => r.time);
      const spanH = Math.max((now / 1000 - Math.min(...times)) / 3600, RANK_SPAN_FLOOR_H);
      return { t, rate: times.length / spanH, activeAt: Math.max(...times) * 1000 };
    })
    .filter(({ activeAt }) => now - activeAt <= MAX_AGE_MS)
    .sort((a, b) => b.rate - a.rate)
    .slice(0, limit)
    .map(({ t, activeAt }, i) => ({
      id: `4chan:${board}:${t.no}`,
      kind: '4chan',
      source: `/${board}/`,
      title: t.sub ? stripHtml(t.sub) : stripHtml(t.com ?? '').slice(0, 140),
      url: `https://boards.4chan.org/${board}/thread/${t.no}`,
      domain: null,
      rank: i + 1,
      postedAt: t.time * 1000,
      activeAt,
      replies: t.replies,
      // For the hover panel: the opening post, its file, and the replies the catalog already carries.
      preview: {
        paragraphs: paragraphs(t.com ?? ''),
        replies: t.last_replies.map((r) => stripHtml(r.com ?? '')).filter(Boolean),
        image: threadImage(board, t),
      },
    }))
    .filter((it) => it.title.length > 0);
}

// The opening post's file on 4chan's image server (tim is its stored name). A still image is shown
// as posted; a video or PDF as the thumbnail 4chan makes for every file. A spoilered file stays
// hidden, as it is on the board.
function threadImage(board, t) {
  if (!t.tim || !t.ext || t.spoiler || t.filedeleted) return null;
  return `https://i.4cdn.org/${board}/${t.tim}${/^\.(jpg|png|gif)$/.test(t.ext) ? t.ext : 's.jpg'}`;
}

// Round-robin by rank so one chatty source can't fill the whole crawl.
function interleave(lists) {
  const out = [];
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest; i++) for (const l of lists) if (l[i]) out.push(l[i]);
  return out;
}

// Sources of one kind (six subreddits, five news sites) take turns among themselves first, so they
// count as one share rather than six. The kinds are then spread through the ticker in proportion
// to their headline counts by smooth weighted round-robin, the method nginx uses to spread requests
// over servers: each step every kind gains credit equal to its count, the one with the most goes
// next and pays back the total. Plain SWRR repeats in cycles that both end and start with the
// biggest kind (Reddit twice in a row every 39 headlines at 10 Nov 2026's shares), so the kind that
// just went sits out a step when another kind is owed one (has credit); it keeps its credit and
// goes next. Sitting out when nobody is owed would use up the small kinds early and leave the big
// one to run on alone at the end.
function mix(lists) {
  const byKind = new Map();
  for (const l of lists) {
    if (!l.length) continue;
    if (!byKind.has(l[0].kind)) byKind.set(l[0].kind, []);
    byKind.get(l[0].kind).push(l);
  }
  const streams = [...byKind.values()].map(interleave);
  const total = streams.reduce((n, s) => n + s.length, 0);
  const credit = streams.map(() => 0);
  const taken = streams.map(() => 0);
  const left = (i) => taken[i] < streams[i].length;
  const out = [];
  let last = -1;
  for (let step = 0; step < total; step++) {
    for (let i = 0; i < streams.length; i++) credit[i] += streams[i].length;
    const sitOut = streams.some((_, i) => i !== last && left(i) && credit[i] > 0) ? last : -1;
    let best = -1;
    for (let i = 0; i < streams.length; i++) {
      if (!left(i) || i === sitOut) continue;
      if (best < 0 || credit[i] > credit[best]) best = i;
    }
    credit[best] -= total;
    last = best;
    out.push(streams[best][taken[best]++]);
  }
  return out;
}

module.exports = {
  setFetch,
  get,
  REQUEST_TIMEOUT_MS,
  paragraphs,
  httpsImage,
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
  xWoeid,
  xLabel,
  fetchXTrends,
  parseXTrends,
  fetchHackerNews,
  parseHnStories,
  fetchMastodonLinks,
  parseMastodonLinks,
  OUTLET_GROUPS,
  OUTLETS,
  parseOutletRef,
  feedDoc,
  resolveOutlet,
  fetchOutlet,
  parseOutletFeed,
  fetchBoard,
  rankThreads,
  interleave,
  mix,
  MAX_AGE_MS,
  stripHtml,
};
