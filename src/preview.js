// What the hover panel shows for each kind of headline, and the requests it makes when it opens.
// No Electron imports, like feeds.js, so tools/probe.mjs can run it. Nothing here is fetched until
// a panel opens; YouTube, 4chan and Reddit text posts never need a request at all.
const { Readability } = require('@mozilla/readability');
const { parseHTML } = require('linkedom');
const { get, paragraphs, REQUEST_TIMEOUT_MS } = require('./feeds');

// A long feature runs 5,000–8,000 words (about 40,000 characters); past that the panel stops and
// Open in browser has the rest. The cap keeps one huge page from filling the panel's memory.
const ARTICLE_MAX_CHARS = 40_000;
const BLUESKY_TOP_POSTS = 5;
// A comment is shown whole up to about a minute's reading.
const COMMENT_MAX_CHARS = 1_500;

const hostOf = (url) => new URL(url).hostname.replace(/^www\./, '');

// Readability (Firefox's reader view) finds the article in the page; only its text is kept, as
// headings, paragraphs, quotes, list items and code. Nothing from the page is ever rendered as HTML.
const BLOCK = 'h1,h2,h3,h4,h5,h6,p,li,pre,blockquote';

function articleBlocks(html, title) {
  const art = new Readability(parseHTML(html).document).parse();
  if (!art?.content) return null;
  const { document } = parseHTML(`<!doctype html><html><body>${art.content}</body></html>`);
  const blocks = [];
  let used = 0;
  for (const el of document.querySelectorAll(BLOCK)) {
    // A quote or list item made of paragraphs is taken paragraph by paragraph.
    if (el.querySelector(BLOCK)) continue;
    const tag = el.tagName.toLowerCase();
    const text = tag === 'pre' ? el.textContent.replace(/\s+$/, '') : el.textContent.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const type = tag === 'pre' ? 'code'
      : /^h\d$/.test(tag) ? 'heading'
        : el.closest('blockquote') ? 'quote'
          : tag === 'li' ? 'item' : 'text';
    if (used + text.length > ARTICLE_MAX_CHARS) {
      blocks.push({ type, text: `${text.slice(0, Math.max(0, ARTICLE_MAX_CHARS - used)).trimEnd()}…` });
      break;
    }
    blocks.push({ type, text });
    used += text.length;
  }
  // Many pages repeat their headline at the top of the article; the panel already shows it.
  const same = (s) => s.toLowerCase().replace(/\W+/g, ' ').trim();
  if (blocks.length && same(blocks[0].text) === same(title)) blocks.shift();
  if (!blocks.length) return null;
  const words = blocks.reduce((n, b) => n + b.text.split(/\s+/).length, 0);
  return { blocks, words };
}

async function fetchArticle(url, title) {
  const res = await get(url, { Accept: 'text/html' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = (res.headers.get('content-type') ?? '').split(';')[0];
  if (!/html/i.test(type)) throw new Error(`not a web page (${type || 'no type given'})`);
  const art = articleBlocks(await res.text(), title);
  if (!art) throw new Error('no article text found');
  return { ...art, site: hostOf(res.url || url) };
}

async function fetchHnComments(ids) {
  const items = await Promise.all(ids.map(async (id) => {
    const r = await get(`https://hacker-news.firebaseio.com/v0/item/${id}.json`);
    if (!r.ok) throw new Error(`comment ${id}: HTTP ${r.status}`);
    return r.json();
  }));
  return items
    .filter((c) => c && !c.dead && !c.deleted && c.text)
    .map((c) => ({ by: c.by, paragraphs: paragraphs(c.text, COMMENT_MAX_CHARS) }));
}

// The trend's own feed, in Bluesky's order. Post text is plain text; posts that are only a picture
// or a quote of another post have none and are skipped.
async function fetchBlueskyPosts(feedUri) {
  const res = await get(`https://public.api.bsky.app/xrpc/app.bsky.feed.getFeed?feed=${encodeURIComponent(feedUri)}&limit=${BLUESKY_TOP_POSTS}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  if (!Array.isArray(body.feed)) throw new Error('unexpected response shape');
  return body.feed
    .map((f) => f.post)
    .filter((p) => typeof p?.record?.text === 'string' && p.record.text.trim())
    .map((p) => ({
      by: `${p.author.displayName || p.author.handle} @${p.author.handle}${Number.isFinite(p.likeCount) ? `, ${p.likeCount.toLocaleString('en-US')} likes` : ''}`,
      paragraphs: p.record.text.split(/\n+/).map((s) => s.trim()).filter(Boolean),
    }));
}

// The article a headline stands for, when the panel should read it. Reddit and HN headlines open
// their discussion, so their article is the submitted link. A Google Trends topic without a news
// story falls back to a Google search, which is no article.
function articleUrl(item) {
  if (item.kind === 'reddit' || item.kind === 'hn') return item.link ?? null;
  if (item.kind === 'outlet' || item.kind === 'mastodon') return item.url;
  if (item.kind === 'gtrends') return hostOf(item.url) === 'google.com' ? null : item.url;
  return null;
}

// The requests a panel makes for this item, as [part, key] pairs. key also names the result in
// main.js's cache, so reopening a panel reuses it.
function previewRequests(item) {
  const out = [];
  const article = articleUrl(item);
  if (article) out.push(['article', article]);
  if (item.kind === 'hn' && item.kids?.length) out.push(['comments', item.kids.join(',')]);
  if (item.kind === 'bluesky' && item.feed) out.push(['posts', item.feed]);
  return out;
}

async function fetchPreviewPart(part, key, item) {
  try {
    if (part === 'article') return await fetchArticle(key, item.title);
    if (part === 'comments') return await fetchHnComments(key.split(',').map(Number));
    return await fetchBlueskyPosts(key);
  } catch (e) {
    // The panel shows this message as it is; "This operation was aborted" says nothing about why.
    throw new Error(e.name === 'TimeoutError' ? `no answer in ${REQUEST_TIMEOUT_MS / 1000} s` : e.message);
  }
}

const textBlocks = (paras) => paras.map((text) => ({ type: 'text', text }));

// What the panel draws: sections top to bottom, and a status line naming where the main text came
// from. got holds each requested part as {loading} | {value} | {error}.
function previewView(item, got) {
  const own = item.preview ?? {};
  const sections = [];
  let status = '';
  const empty = (note) => sections.push({ note });

  if (item.kind === 'gtrends' && own.related?.length) {
    sections.push({ heading: 'Related headlines', entries: own.related.map((r) => ({ by: r.source, paragraphs: [r.title] })) });
  }
  const url = articleUrl(item);
  if (url) {
    const site = hostOf(url);
    const a = got.article ?? { loading: true };
    // Until the article arrives, or when it can't be read, the feed's own text stands in for it.
    const fallback = own.paragraphs?.length ? own.paragraphs : own.summary ? [own.summary] : [];
    if (a.value) {
      sections.push({ blocks: a.value.blocks });
      status = `${a.value.words.toLocaleString('en-US')} words from ${a.value.site}`;
    } else {
      if (fallback.length) sections.push({ blocks: textBlocks(fallback) });
      status = a.loading
        ? `Fetching the article from ${site}…`
        : `${site}: ${a.error}${fallback.length ? '; showing the feed’s description' : ''}`;
    }
  } else if (own.paragraphs?.length) {
    sections.push({ blocks: textBlocks(own.paragraphs) });
  } else if (item.kind === 'youtube') {
    empty('This video has no description.');
  } else if (item.kind === 'reddit') {
    // Image, video and gallery posts link back to Reddit and carry no text.
    empty('This post has no text.');
  } else if (item.kind === 'x') {
    empty('X sends its trends without posts. Open in browser shows them on X.');
  }

  const listPart = (heading, state) => {
    if (!state) return;
    if (state.loading) sections.push({ heading, note: 'Fetching…' });
    else if (state.error) sections.push({ heading, note: `Couldn’t load them: ${state.error}` });
    else if (state.value.length) sections.push({ heading, entries: state.value });
    else sections.push({ heading, note: 'None to show.' });
  };
  if (item.kind === 'hn') listPart('Top comments', item.kids?.length ? (got.comments ?? { loading: true }) : null);
  if (item.kind === 'bluesky') listPart('Top posts', item.feed ? (got.posts ?? { loading: true }) : null);
  if (item.kind === '4chan' && own.replies?.length) {
    sections.push({ heading: 'Latest replies', entries: own.replies.map((text) => ({ paragraphs: [text] })) });
  }
  return { sections, status };
}

module.exports = { articleBlocks, fetchArticle, fetchHnComments, fetchBlueskyPosts, previewRequests, fetchPreviewPart, previewView };
