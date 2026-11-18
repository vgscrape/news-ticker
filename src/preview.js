// What the hover panel shows for each kind of headline, and the requests it makes when it opens.
// No Electron imports, like feeds.js, so tools/probe.mjs can run it. Nothing here is fetched until
// a panel opens; YouTube, 4chan and Reddit text posts never need a request at all.
const { Readability } = require('@mozilla/readability');
const { parseHTML } = require('linkedom');
const { get, paragraphs, httpsImage, REQUEST_TIMEOUT_MS } = require('./feeds');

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

function articleBlocks(html, title, pageUrl) {
  return articleText(parseHTML(html).document, title, pageUrl);
}

// The address an article link points to, kept only for web pages: no mailto:, javascript: or links
// to a spot on the same page. Readability can't resolve relative links under linkedom (no base
// address), so they are resolved here against the page.
function linkHref(a, pageUrl) {
  const raw = a.getAttribute('href');
  if (!raw) return null;
  try {
    const u = new URL(raw, pageUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (pageUrl && u.hash && u.href.split('#')[0] === new URL(pageUrl).href.split('#')[0]) return null;
    return u.href;
  } catch {
    return null;
  }
}

// A block's text with whitespace collapsed, as textContent plus the same replace and trim would give,
// and where each of its links sits in that text: [{start, end, href}].
function inlineText(el, pageUrl) {
  let text = '';
  const links = [];
  const walk = (node, href) => {
    for (const n of node.childNodes) {
      if (n.nodeType === 1) {
        if (n.tagName === 'BR') {
          if (text && !text.endsWith(' ')) text += ' ';
        } else {
          walk(n, href ?? (n.tagName === 'A' ? linkHref(n, pageUrl) : null));
        }
        continue;
      }
      if (n.nodeType !== 3) continue;
      let t = n.textContent.replace(/\s+/g, ' ');
      if (!text || text.endsWith(' ')) t = t.replace(/^ /, '');
      if (!t) continue;
      if (href) {
        const last = links.at(-1);
        if (last?.href === href && last.end === text.length) last.end += t.length;
        else links.push({ start: text.length, end: text.length + t.length, href });
      }
      text += t;
    }
  };
  walk(el, null);
  text = text.replace(/ $/, '');
  // A link's own edge spaces aren't underlined.
  const kept = [];
  for (const l of links) {
    l.end = Math.min(l.end, text.length);
    while (l.start < l.end && text[l.start] === ' ') l.start++;
    while (l.end > l.start && text[l.end - 1] === ' ') l.end--;
    if (l.end > l.start) kept.push(l);
  }
  return { text, links: kept };
}

function articleText(document, title, pageUrl) {
  const art = new Readability(document).parse();
  if (!art?.content) return null;
  const { document: content } = parseHTML(`<!doctype html><html><body>${art.content}</body></html>`);
  const blocks = [];
  let used = 0;
  for (const el of content.querySelectorAll(BLOCK)) {
    // A quote or list item made of paragraphs is taken paragraph by paragraph.
    if (el.querySelector(BLOCK)) continue;
    const tag = el.tagName.toLowerCase();
    const { text, links } = tag === 'pre' ? { text: el.textContent.replace(/\s+$/, ''), links: [] } : inlineText(el, pageUrl);
    if (!text) continue;
    const type = tag === 'pre' ? 'code'
      : /^h\d$/.test(tag) ? 'heading'
        : el.closest('blockquote') ? 'quote'
          : tag === 'li' ? 'item' : 'text';
    if (used + text.length > ARTICLE_MAX_CHARS) {
      const cut = `${text.slice(0, Math.max(0, ARTICLE_MAX_CHARS - used)).trimEnd()}…`;
      const inCut = links.filter((l) => l.start < cut.length - 1).map((l) => ({ ...l, end: Math.min(l.end, cut.length - 1) }));
      blocks.push(inCut.length ? { type, text: cut, links: inCut } : { type, text: cut });
      break;
    }
    blocks.push(links.length ? { type, text, links } : { type, text });
    used += text.length;
  }
  // Many pages repeat their headline at the top of the article; the panel already shows it.
  const same = (s) => s.toLowerCase().replace(/\W+/g, ' ').trim();
  if (blocks.length && same(blocks[0].text) === same(title)) blocks.shift();
  if (!blocks.length) return null;
  const words = blocks.reduce((n, b) => n + b.text.split(/\s+/).length, 0);
  return { blocks, words };
}

// The picture a page names for link previews. Sites size it for sharing (1200×630 is common), so it
// is usually larger than the thumbnail in their feed. Relative addresses are resolved against the
// page.
const SHARE_IMAGE = ['meta[property="og:image:secure_url"]', 'meta[property="og:image"]', 'meta[name="og:image"]', 'meta[name="twitter:image"]', 'meta[property="twitter:image"]'];

function shareImage(document, pageUrl) {
  for (const sel of SHARE_IMAGE) {
    const url = httpsImage(document.querySelector(sel)?.getAttribute('content'), pageUrl);
    if (url) return url;
  }
  return null;
}

// A page with a picture but no readable text (a video page, a gallery) still gives the panel its
// picture; blocks is then null and the panel says no article text was found.
async function fetchArticle(url, title) {
  const res = await get(url, { Accept: 'text/html' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = (res.headers.get('content-type') ?? '').split(';')[0];
  if (!/html/i.test(type)) throw new Error(`not a web page (${type || 'no type given'})`);
  const page = res.url || url;
  const { document } = parseHTML(await res.text());
  // Read first: Readability rewrites the document it is given.
  const image = shareImage(document, page);
  const art = articleText(document, title, page);
  if (!art && !image) throw new Error('no article text found');
  return { blocks: art?.blocks ?? null, words: art?.words ?? 0, site: hostOf(page), image };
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
    if (a.value?.blocks) {
      sections.push({ blocks: a.value.blocks });
      status = `${a.value.words.toLocaleString('en-US')} words from ${a.value.site}`;
    } else {
      if (fallback.length) sections.push({ blocks: textBlocks(fallback) });
      status = a.loading
        ? `Fetching the article from ${site}…`
        : `${site}: ${a.error ?? 'no article text found'}${fallback.length ? '; showing the feed’s description' : ''}`;
    }
  } else if (own.paragraphs?.length) {
    sections.push({ blocks: textBlocks(own.paragraphs) });
  } else if (item.kind === 'youtube') {
    empty('This video has no description.');
  } else if (item.kind === 'reddit' && own.textUnread) {
    // Reddit's list of several subreddits leaves out a text post's body.
    empty('Reddit’s list leaves out this post’s text. Open in browser to read it.');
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
  for (const s of sections) {
    for (const b of s.blocks ?? []) {
      const links = withBareUrls(b.text, b.links);
      if (links.length) b.links = links;
    }
    for (const e of s.entries ?? []) {
      const links = e.paragraphs.map((p) => withBareUrls(p));
      if (links.some((l) => l.length)) e.links = links;
    }
  }
  return { sections, status, image: previewImage(item, got) };
}

// Addresses typed out in a post or comment (4chan and Reddit posts paste them as plain text) become
// links too. A sentence's closing punctuation isn't part of the address, nor is a closing bracket
// the address didn't open.
const BARE_URL = /\bhttps?:\/\/[^\s<>"'\u2018-\u201f]+/g;

function withBareUrls(text, links = []) {
  const out = [...links];
  for (const m of text.matchAll(BARE_URL)) {
    let url = m[0].replace(/[.,;:!?…*]+$/, '');
    while (/[)\]]$/.test(url) && url.split(url.at(-1) === ')' ? '(' : '[').length <= url.split(url.at(-1)).length - 1) url = url.slice(0, -1);
    const start = m.index;
    const end = start + url.length;
    if (out.some((l) => l.start < end && start < l.end)) continue;
    try {
      out.push({ start, end, href: new URL(url).href });
    } catch {
      // Not an address after all ("http://" alone); it stays plain text.
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

// Every address the panel shows as a link; main opens only these from the panel.
function viewLinks(view) {
  const out = new Set();
  for (const s of view.sections) {
    for (const b of s.blocks ?? []) for (const l of b.links ?? []) out.add(l.href);
    for (const e of s.entries ?? []) for (const ls of e.links ?? []) for (const l of ls) out.add(l.href);
  }
  return out;
}

// Reddit, YouTube and 4chan attach the post's own picture, so it stays. For an article the page's
// share picture wins once it is read, since feeds often send a thumbnail (BBC's are 240 px wide);
// until then, or when the page can't be read, the feed's picture stands in.
const OWN_PICTURE = new Set(['reddit', 'youtube', '4chan']);

function previewImage(item, got) {
  const feed = item.preview?.image ?? null;
  const page = got.article?.value?.image ?? null;
  return OWN_PICTURE.has(item.kind) ? feed ?? page : page ?? feed;
}

module.exports = { viewLinks, articleBlocks, shareImage, fetchArticle, fetchHnComments, fetchBlueskyPosts, previewRequests, fetchPreviewPart, previewView };
