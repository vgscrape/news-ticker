// Live check of the feed layer: hits the real endpoints once each and asserts the shape.
// Usage: npm run probe -- [subreddit] [board]
// npm run probe starts it through tools/probe-electron.cjs, so requests use the app's network
// stack. Run directly with node it uses Node's fetch, which Reddit answers with 403.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const viaElectron = Boolean(process.versions.electron);
const {
  fetchSubreddit,
  fetchRedditTop,
  parseRedditFeed,
  parseYoutubeRef,
  resolveYoutubeChannel,
  fetchYoutube,
  fetchGoogleTrends,
  fetchBlueskyTrends,
  xLabel,
  fetchXTrends,
  parseXTrends,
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
  mix,
  stripHtml,
  get,
} = require('../src/feeds.js');
const { viewLinks, articleBlocks, shareImage, fetchArticle, fetchHnComments, fetchBlueskyPosts, previewRequests, previewView } = require('../src/preview.js');
const { parseHTML } = require('linkedom');

const sub = process.argv[2] ?? 'worldnews';
const board = process.argv[3] ?? 'news';

function checkItem(it) {
  assert.ok(it.title && typeof it.title === 'string', `title missing on ${it.id}`);
  assert.ok(!/<[a-z]/i.test(it.title), `html left in title: ${it.title}`);
  assert.ok(/^https:\/\//.test(it.url), `bad url ${it.url}`);
  // Mastodon link cards and outlet feeds may have no dates, and X trends never do; every other
  // source always has a time.
  const undated = (it.kind === 'mastodon' || it.kind === 'outlet' || it.kind === 'x') && it.postedAt === null;
  assert.ok(undated || Number.isFinite(it.postedAt), `bad postedAt on ${it.id}`);
}

// Offline checks first, so a network failure still tells us the parsers are right.
assert.equal(stripHtml('Joe&#039;s <b>post</b><br>line<wbr>two &amp; more'), "Joe's post linetwo & more");

// A crosspost's [link] is a path on reddit, not an address; it once failed the whole feed.
{
  const entry = (id, href) => `<entry><category term="accelerate"/><id>${id}</id><title>t ${id}</title>`
    + `<link href="https://www.reddit.com/r/accelerate/comments/${id}/x/"/><published>2026-11-15T20:00:00+00:00</published>`
    + `<content type="html">&lt;span&gt;&lt;a href=&quot;${href}&quot;&gt;[link]&lt;/a&gt;&lt;/span&gt;</content></entry>`;
  const feed = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${entry('t3_a', '/r/LocalLLaMA/comments/1xw/poll/')}${entry('t3_b', 'https://example.com/story')}</feed>`;
  const [cross, article] = parseRedditFeed(feed, ['accelerate']).get('accelerate');
  assert.equal(cross.domain, null, 'a crosspost reads as a reddit discussion');
  assert.equal(article.domain, 'example.com');
  console.log('reddit crosspost: parsed, no domain; article beside it keeps example.com');
}
const now = 1_800_000_000_000;
// 4chan ranks by the pace of the last 5 replies, whatever the thread's age, and drops threads with
// no reply in a day. Times are seconds, as in the catalog.
const s = now / 1000;
const lastFive = (...agoS) => agoS.map((a, i) => ({ no: 100 + i, time: s - a, com: `reply &gt;${i}` }));
const ranked = rankThreads('x', [
  { no: 1, time: s - 9 * 86400, replies: 700, sub: 'week-old general, busy now', last_replies: lastFive(1200, 900, 600, 300, 60) }, // 5 in 20 min
  { no: 2, time: s - 3600, replies: 60, sub: 'new, slowing', last_replies: lastFive(3000, 2400, 1800, 1200, 600) },               // 5 in 50 min
  { no: 3, time: s - 20 * 86400, replies: 300, sub: 'went quiet two days ago', last_replies: lastFive(200000, 190000, 180000, 175000, 172900) },
  { no: 4, time: s - 60, replies: 4, sub: 'too few replies', last_replies: lastFive(50, 40, 30, 20) },
  { no: 5, time: s - 60, replies: 900, sub: 'sticky', sticky: 1, last_replies: lastFive(5, 4, 3, 2, 1) },
], 10, now);
assert.deepEqual(ranked.map((r) => r.title), ['week-old general, busy now', 'new, slowing']);
assert.equal(ranked[0].activeAt, (s - 60) * 1000);
assert.deepEqual(ranked[0].preview.replies[0], 'reply >0');
assert.deepEqual(interleave([[1, 2, 3], ['a']]), [1, 'a', 2, 3]);
// Mixing at the shares the ticker had on 10 Nov 2026: six subreddits, five news sites, three
// boards, two channels, HN and three trend sources (195 headlines, Reddit 60 of them). Every
// headline comes out once, no kind twice in a row, each subreddit keeps its own order, and the
// opening isn't a run of subreddits.
const src = (kind, name, n) => Array.from({ length: n }, (_, i) => ({ id: `${kind}/${name}:${i}`, kind }));
const shares = [
  ...['worldnews', 'news', 'technology', 'claude', 'pcgaming', 'games'].map((s) => src('reddit', s, 10)),
  src('hn', 'hn', 10),
  ...['ap', 'reuters'].map((c) => src('youtube', c, 10)),
  ...['bbc', 'npr', 'abc', 'guardian', 'aljazeera'].map((o) => src('outlet', o, 10)),
  src('gtrends', 'g', 10), src('bluesky', 'b', 5), src('mastodon', 'm', 10),
  ...['news', 'v', 'g'].map((b) => src('4chan', b, 10)),
];
const mixed = mix(shares);
const longestRun = (l) => l.reduce((acc, it, i) => {
  acc.run = i > 0 && it.kind === l[i - 1].kind ? acc.run + 1 : 1;
  acc.max = Math.max(acc.max, acc.run);
  return acc;
}, { run: 0, max: 0 }).max;
assert.equal(mixed.length, 195);
assert.equal(new Set(mixed.map((i) => i.id)).size, 195);
assert.equal(longestRun(mixed), 1, 'a kind ran twice in a row');
assert.deepEqual(mixed.filter((i) => i.id.startsWith('reddit/worldnews:')).map((i) => i.id), shares[0].map((i) => i.id));
assert.ok(mixed.slice(0, 10).filter((i) => i.kind === 'reddit').length <= 4, 'Reddit crowds the opening');
// A kind with most of the headlines is spaced out, not left to run on at the end: at 30 to 5,
// runs of at most 6 and HN still near the end.
const heavy = mix([src('reddit', 'a', 30), src('hn', 'h', 5)]);
assert.ok(longestRun(heavy) <= 6 && heavy.findLastIndex((i) => i.kind === 'hn') >= 28, heavy.map((i) => i.kind[0]).join(''));
assert.deepEqual(mix([[], src('hn', 'hn', 2)]).map((i) => i.id), ['hn/hn:0', 'hn/hn:1']);
// Combined feed: entries split by <category term>, case-insensitively, ranks counted per subreddit.
const entry = (id, term) =>
  `<entry><category term="${term}" label="r/${term}"/><content type="html">x</content><id>${id}</id>` +
  `<link href="https://www.reddit.com/r/${term}/comments/${id}/" /><published>2026-11-09T04:02:37+00:00</published><title>${id}</title></entry>`;
const groups = parseRedditFeed(
  `<feed xmlns="http://www.w3.org/2005/Atom">${entry('t3_a', 'worldnews')}${entry('t3_b', 'ClaudeAI')}${entry('t3_c', 'worldnews')}${entry('t3_d', 'other')}</feed>`,
  ['worldnews', 'claudeai'],
);
assert.deepEqual(groups.get('worldnews').map((i) => [i.title, i.rank]), [['t3_a', 1], ['t3_c', 2]]);
assert.deepEqual(groups.get('claudeai').map((i) => [i.source, i.rank]), [['r/claudeai', 1]]);
// YouTube channel references in the forms people paste.
const UC = 'UChqUTb7kYRX8-EiaN3XFrSQ';
assert.deepEqual(parseYoutubeRef('@Reuters'), { handle: '@Reuters' });
assert.deepEqual(parseYoutubeRef('https://www.youtube.com/@Reuters/videos'), { handle: '@Reuters' });
assert.deepEqual(parseYoutubeRef(UC), { id: UC });
assert.deepEqual(parseYoutubeRef(`youtube.com/channel/${UC}?si=x`), { id: UC });
assert.equal(parseYoutubeRef('Reuters'), null);
assert.equal(parseYoutubeRef('https://example.com/@Reuters'), null);
// HN: job ads, dead and missing (null) items are dropped and ranks close up; a text post or a
// link back to HN itself shows no domain; the ticker opens the discussion page either way.
const hn = parseHnStories([
  { id: 1, type: 'story', title: 'Q&A with a <tag>', url: 'https://www.example.com/a', score: 50, descendants: 7, time: 1_800_000_000 },
  { id: 2, type: 'job', title: 'X (YC S23) is hiring', url: 'https://www.ycombinator.com/jobs', score: 1, time: 1_800_000_000 },
  null,
  { id: 3, type: 'story', title: 'dead', dead: true, score: 1, time: 1_800_000_000 },
  { id: 4, type: 'story', title: 'Ask HN: anything?', score: 9, time: 1_800_000_000 },
  { id: 5, type: 'story', title: 'Going back two years on HN', url: 'https://news.ycombinator.com/item?id=9', score: 3, descendants: 0, time: 1_800_000_000 },
], 10);
assert.deepEqual(hn.map((i) => [i.rank, i.title, i.domain, i.replies]), [
  [1, 'Q&A with a <tag>', 'example.com', 7],
  [2, 'Ask HN: anything?', null, 0],
  [3, 'Going back two years on HN', null, 0],
]);
assert.equal(hn[0].url, 'https://news.ycombinator.com/item?id=1');
// Mastodon: posts are today + yesterday (counts arrive as strings), entities decoded, no date kept as null.
const day = (uses) => ({ day: '0', accounts: uses, uses });
const masto = parseMastodonLinks([
  { url: 'https://www.example.org/x', title: 'Rock &amp; roll', published_at: '2026-11-09T14:02:49.000Z', history: [day('120'), day('7'), day('500')] },
  { url: 'http://insecure.example/y', title: 'plain http', published_at: null, history: [day('9')] },
  { url: 'https://example.net/z', title: 'undated', published_at: null, history: [day('3')] },
], 10);
assert.deepEqual(masto.map((i) => [i.title, i.posts, i.domain, i.postedAt]), [
  ['Rock & roll', 127, 'example.org', Date.parse('2026-11-09T14:02:49.000Z')],
  ['undated', 3, 'example.net', null],
]);
// Outlet feeds: RSS keeps the outlet's own order (not re-sorted by date), decodes NBC-style
// double-encoded apostrophes, and drops repeats, plain-http links and headlines over 2 days old.
const feedNow = Date.parse('2026-11-10T18:00:00Z');
const rss = feedDoc(`<rss version="2.0"><channel><title>Example News</title>
  <item><title>Lead story, 5 h old</title><link>https://example.com/lead</link><pubDate>Tue, 10 Nov 2026 13:00:00 GMT</pubDate></item>
  <item><title>Newer story, 1 h old</title><link>https://example.com/newer</link><pubDate>Tue, 10 Nov 2026 17:00:00 GMT</pubDate></item>
  <item><title>Hegseth calls it a &amp;#39;farce&amp;#39;</title><link>https://example.com/farce</link><pubDate>Tue, 10 Nov 2026 16:00:00 GMT</pubDate></item>
  <item><title>Hegseth calls it a &amp;#39;farce&amp;#39;</title><link>https://example.com/farce-2</link><pubDate>Tue, 10 Nov 2026 16:00:00 GMT</pubDate></item>
  <item><title>Plain http</title><link>http://example.com/http</link></item>
  <item><title>Three days old</title><link>https://example.com/old</link><pubDate>Sat, 07 Nov 2026 12:00:00 GMT</pubDate></item>
  <item><title><![CDATA[Undated
    story]]></title><link>https://example.com/undated</link></item>
</channel></rss>`);
assert.equal(rss.title, 'Example News');
const out = parseOutletFeed(rss.entries, { title: 'Example News' }, 10, feedNow);
assert.deepEqual(out.map((i) => [i.rank, i.title, i.postedAt === null]), [
  [1, 'Lead story, 5 h old', false],
  [2, 'Newer story, 1 h old', false],
  [3, "Hegseth calls it a 'farce'", false],
  [4, 'Undated story', true],
]);
assert.equal(parseOutletFeed(rss.entries, { title: 'x' }, 2, feedNow).length, 2);
// A list ranked by readers (NYT Most Viewed) keeps old articles.
assert.ok(parseOutletFeed(rss.entries, { title: 'x', byViews: true }, 10, feedNow).some((i) => i.title === 'Three days old'));
// Atom: the alternate link, a title with type="html".
const atom = feedDoc(`<feed xmlns="http://www.w3.org/2005/Atom"><title type="text">The Example</title>
  <entry><title type="html">Q&amp;amp;A: chips</title><link rel="replies" href="https://example.com/c"/><link rel="alternate" href="https://example.com/qa"/><published>2026-11-10T17:30:00Z</published></entry>
</feed>`);
assert.equal(atom.title, 'The Example');
assert.deepEqual(parseOutletFeed(atom.entries, { title: 'x' }, 10, feedNow).map((i) => [i.title, i.url]), [['Q&A: chips', 'https://example.com/qa']]);
assert.throws(() => feedDoc('<html><body>not a feed</body></html>'), /not an RSS or Atom feed/);
assert.deepEqual(parseOutletRef('BBC'), { key: 'bbc' });
assert.deepEqual(parseOutletRef('https://example.com/feed.xml'), { url: 'https://example.com/feed.xml' });
assert.equal(parseOutletRef('bbc.co.uk'), null);
assert.equal(parseOutletRef('ftp://example.com/feed'), null);
// X trends, in the shape of the example response in X's docs: a hashtag is URL-encoded into the
// search link, a missing count stays null, a blank name is dropped.
const xt = parseXTrends([
  { trend_name: '#AI', tweet_count: 125000 },
  { trend_name: 'Breaking News' },
  { trend_name: '  ' },
], 'US', 10);
xt.forEach(checkItem);
assert.deepEqual(xt.map((i) => [i.rank, i.title, i.posts, i.url, i.source]), [
  [1, '#AI', 125000, 'https://x.com/search?q=%23AI', 'X'],
  [2, 'Breaking News', null, 'https://x.com/search?q=Breaking%20News', 'X'],
]);
assert.equal(xt[0].id, 'x:23424977:#ai');
assert.equal(parseXTrends([{ trend_name: 'a' }, { trend_name: 'b' }], 'GB', 1).length, 1);
assert.deepEqual(['US', 'GB', 'DE'].map(xLabel), ['X', 'X GB', 'X worldwide']);

// Hover panel. A Reddit text post's body comes from the feed, without Reddit's "submitted by" footer.
const textPost = parseRedditFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><category term="news"/>
  <content type="html">&lt;!-- SC_OFF --&gt;&lt;div class="md"&gt;&lt;p&gt;First point.&lt;/p&gt;&lt;p&gt;Second &amp;amp; third.&lt;/p&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt; &amp;#32; submitted by &lt;a href="https://www.reddit.com/user/x"&gt;/u/x&lt;/a&gt; &lt;a href="https://www.reddit.com/r/news/comments/t3_e/"&gt;[link]&lt;/a&gt;</content>
  <id>t3_e</id><link href="https://www.reddit.com/r/news/comments/t3_e/"/><published>2026-11-09T04:02:37+00:00</published><title>Self post</title></entry></feed>`, ['news']).get('news')[0];
assert.deepEqual(textPost.preview, { paragraphs: ['First point.', 'Second & third.'], image: null });
assert.equal(textPost.link, null);
// Readability finds the article and only its text comes through: no menu, script or footer, the
// repeated headline dropped, a quote's paragraphs marked as quote, list items kept as items.
const longPara = (n) => `Paragraph ${n} of the story carries enough ordinary words to look like an article to a reader view, which weighs text length and commas, so it goes on a little, and then a little more.`;
const art = articleBlocks(`<!doctype html><html><head><title>Big news | Example</title><script>var tracking = 1;</script></head><body>
  <nav><a href="/">Home</a><a href="/world">World</a></nav>
  <article><h1>Big news</h1><p>${longPara(1)}</p><p>${longPara(2)}</p>
    <blockquote><p>A quoted line, as said.</p></blockquote><h2>What happens next</h2>
    <ul><li>First step</li><li>Second step</li></ul><p>${longPara(3)}</p></article>
  <footer>© Example 2026. All rights reserved.</footer></body></html>`, 'Big news');
assert.deepEqual(art.blocks.map((b) => b.type), ['text', 'text', 'quote', 'heading', 'item', 'item', 'text']);
assert.ok(!art.blocks.some((b) => /tracking|Home|rights reserved/.test(b.text)), JSON.stringify(art.blocks));
assert.equal(art.blocks[2].text, 'A quoted line, as said.');
// Links: an article's own links keep their place in the collapsed text, resolved against the page,
// with same-page jumps and mailto: left as text; addresses typed into a post become links without
// the sentence's full stop or a bracket they didn't open; main opens only the links the panel shows.
const linked = articleBlocks(`<html><body><article><h1>T</h1><p>${longPara(1)} The <a href="/report">full
    report</a>, a <a href="#top">jump</a> and <a href="mailto:x@y.z">mail</a>.</p><p>${longPara(2)}</p><p>${longPara(3)}</p></article></body></html>`, 'T', 'https://www.example.com/a');
const l0 = linked.blocks[0];
assert.deepEqual(l0.links.map((l) => [l0.text.slice(l.start, l.end), l.href]), [['full report', 'https://www.example.com/report']]);
const chanLinks = previewView({ kind: '4chan', title: 'x', url: 'https://boards.4chan.org/pol/thread/1', preview: { paragraphs: ['Look https://nypost.com/2026/11/12/us-news/x/. LOL (see https://en.wikipedia.org/wiki/Foo_(bar))'] } }, {});
const cb = chanLinks.sections[0].blocks[0];
assert.deepEqual(cb.links.map((l) => l.href), ['https://nypost.com/2026/11/12/us-news/x/', 'https://en.wikipedia.org/wiki/Foo_(bar)']);
assert.deepEqual([...viewLinks(chanLinks)], cb.links.map((l) => l.href));
// What each kind of headline asks for and shows: an outlet while its article loads, after the site
// refuses, and once read; HN's article plus comments; a 4chan thread and an X trend with no request.
const outletItem = { kind: 'outlet', title: 'Big news', url: 'https://www.example.com/a', preview: { summary: 'The feed says this.' } };
assert.deepEqual(previewRequests(outletItem), [['article', 'https://www.example.com/a']]);
assert.deepEqual(previewView(outletItem, {}), { sections: [{ blocks: [{ type: 'text', text: 'The feed says this.' }] }], status: 'Fetching the article from example.com…', image: null });
assert.equal(previewView(outletItem, { article: { error: 'HTTP 403' } }).status, 'example.com: HTTP 403; showing the feed’s description');
assert.deepEqual(previewView(outletItem, { article: { value: { ...art, site: 'example.com' } } }).sections, [{ blocks: art.blocks }]);
const hnItem = { kind: 'hn', title: 'Show HN', url: 'https://news.ycombinator.com/item?id=1', link: 'https://example.org/x', kids: [11, 12] };
assert.deepEqual(previewRequests(hnItem), [['article', 'https://example.org/x'], ['comments', '11,12']]);
assert.deepEqual(previewView(hnItem, { comments: { value: [{ by: 'pg', paragraphs: ['Nice.'] }] } }).sections.at(-1), { heading: 'Top comments', entries: [{ by: 'pg', paragraphs: ['Nice.'] }] });
assert.deepEqual(previewRequests(ranked[0]), []);
assert.deepEqual(previewView(ranked[0], {}).sections.map((s) => s.heading ?? 'text'), ['Latest replies']);
assert.deepEqual(previewView(xt[0], {}).sections, [{ note: 'X sends its trends without posts. Open in browser shows them on X.' }]);
// Pictures. Reddit's media:thumbnail with its escaped '&'; an outlet entry's widest picture (the
// Guardian sends 140 and 460 px versions), an image enclosure rather than a video, no plain http;
// 4chan's file as posted, a video's thumbnail, a spoiler left hidden.
const picPost = parseRedditFeed(`<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/"><entry><category term="pics"/>
  <content type="html">x</content><id>t3_p</id><link href="https://www.reddit.com/r/pics/comments/t3_p/"/><published>2026-11-09T04:02:37+00:00</published>
  <title>Pic</title><media:thumbnail url="https://preview.redd.it/a.jpeg?width=640&amp;crop=smart&amp;s=1"/></entry></feed>`, ['pics']).get('pics')[0];
assert.equal(picPost.preview.image, 'https://preview.redd.it/a.jpeg?width=640&crop=smart&s=1');
const pics = feedDoc(`<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>P</title>
  <item><title>Sized</title><link>https://example.com/1</link>
    <media:content width="140" url="https://img.example.com/a.jpg?width=140&amp;q=85"/><media:content width="460" url="https://img.example.com/a.jpg?width=460&amp;q=85"/></item>
  <item><title>Video first</title><link>https://example.com/2</link>
    <media:content medium="video" url="https://img.example.com/v.mp4"/><enclosure url="https://img.example.com/e.jpg" type="image/jpeg" length="0"/></item>
  <item><title>Plain http</title><link>https://example.com/3</link><media:thumbnail url="http://img.example.com/t.jpg"/></item>
</channel></rss>`);
assert.deepEqual(pics.entries.map((e) => e.image), ['https://img.example.com/a.jpg?width=460&q=85', 'https://img.example.com/e.jpg', null]);
assert.equal(parseOutletFeed(pics.entries, { title: 'P' }, 1, feedNow)[0].preview.image, 'https://img.example.com/a.jpg?width=460&q=85');
const filed = rankThreads('b', [
  { no: 1, time: s - 60, replies: 9, sub: 'still', tim: 1700000000001, ext: '.png', last_replies: lastFive(50, 40, 30, 20, 10) },
  { no: 2, time: s - 60, replies: 9, sub: 'video', tim: 1700000000002, ext: '.webm', last_replies: lastFive(50, 40, 30, 20, 10) },
  { no: 3, time: s - 60, replies: 9, sub: 'spoiler', tim: 1700000000003, ext: '.jpg', spoiler: 1, last_replies: lastFive(50, 40, 30, 20, 10) },
], 10, now);
assert.deepEqual(filed.map((t) => t.preview.image), ['https://i.4cdn.org/b/1700000000001.png', 'https://i.4cdn.org/b/1700000000002s.jpg', null]);
// A page's share picture: og:image before twitter:image, a relative address resolved against the
// page, plain http skipped for the next one.
const page = (head) => parseHTML(`<!doctype html><html><head>${head}</head><body></body></html>`).document;
assert.equal(shareImage(page('<meta name="twitter:image" content="https://x.example/t.jpg"><meta property="og:image" content="/img/lead.jpg">'), 'https://news.example.com/story'), 'https://news.example.com/img/lead.jpg');
assert.equal(shareImage(page('<meta property="og:image" content="http://x.example/a.jpg"><meta name="twitter:image" content="https://x.example/b.jpg">'), 'https://x.example/'), 'https://x.example/b.jpg');
assert.equal(shareImage(page('<title>none</title>'), 'https://x.example/'), null);
// Which picture the panel shows: an article's page picture once read, the feed's until then; a
// Reddit post keeps its own. A page with a picture but no text says so and keeps the feed's text.
const outletPic = { ...outletItem, preview: { summary: 'The feed says this.', image: 'https://feed.example/t.jpg' } };
const ogValue = (blocks) => ({ value: { blocks, words: blocks ? 50 : 0, site: 'example.com', image: 'https://www.example.com/og.jpg' } });
assert.equal(previewView(outletPic, {}).image, 'https://feed.example/t.jpg');
assert.equal(previewView(outletPic, { article: { error: 'HTTP 403' } }).image, 'https://feed.example/t.jpg');
assert.equal(previewView(outletPic, { article: ogValue(art.blocks) }).image, 'https://www.example.com/og.jpg');
const videoPage = previewView(outletPic, { article: ogValue(null) });
assert.deepEqual([videoPage.status, videoPage.image, videoPage.sections], [
  'example.com: no article text found; showing the feed’s description', 'https://www.example.com/og.jpg', [{ blocks: [{ type: 'text', text: 'The feed says this.' }] }],
]);
assert.equal(previewView({ ...picPost, link: 'https://example.com/x' }, { article: ogValue(art.blocks) }).image, picPost.preview.image);
console.log('offline checks ok');

// Reddit allows one anonymous RSS request a minute, so back-to-back probes (or a running ticker
// on the same connection) can see a 429; wait out the window once.
async function politely(fn) {
  try {
    return await fn();
  } catch (e) {
    if (!e.retryAfterS) throw e;
    console.log(`${e.message}; waiting ${e.retryAfterS + 2}s for the rate-limit window`);
    await new Promise((res) => setTimeout(res, (e.retryAfterS + 2) * 1000));
    return fn();
  }
}

const combined = await politely(() => fetchRedditTop([sub, 'pcgaming'], 100));
const counts = [...combined].map(([n, items]) => `r/${n} ${items.length}`).join(', ');
assert.ok(combined.get(sub).length > 0, `combined feed had nothing from r/${sub}`);
console.log(`combined feed: ${counts}`);
await new Promise((res) => setTimeout(res, 62_000));

const r = await politely(() => fetchSubreddit(sub, 10));
assert.ok(r.length > 0, `r/${sub} returned no posts`);
r.forEach(checkItem);
console.log(`r/${sub}: ${r.length} posts, ${r.filter((it) => it.preview.image).length} with a picture`);
for (const it of r.slice(0, 4)) console.log(`  #${it.rank} ${it.title.slice(0, 80)}  [${it.domain ?? 'self'}]`);

const channel = await resolveYoutubeChannel(parseYoutubeRef('@AssociatedPress'));
assert.match(channel.id, /^UC[A-Za-z0-9_-]{22}$/);
const yt = await fetchYoutube(channel, 10);
assert.ok(yt.length > 0, `${channel.title} feed was empty`);
yt.forEach(checkItem);
// Every upload has a thumbnail in the feed.
assert.ok(yt.every((it) => it.preview.image?.startsWith('https://')), 'YouTube video without a thumbnail');
console.log(`YouTube ${channel.handle} -> ${channel.id} "${channel.title}": ${yt.length} videos`);
for (const it of yt.slice(0, 3)) console.log(`  ${it.views ?? '?'} views  ${it.title.slice(0, 80)}`);
const byId = await resolveYoutubeChannel({ id: channel.id });
assert.equal(byId.title, channel.title);

const g = await fetchGoogleTrends('US', 10);
assert.ok(g.length > 0, 'Google Trends returned nothing');
g.forEach(checkItem);
console.log(`Google Trends US: ${g.length} topics`);
for (const it of g.slice(0, 3)) console.log(`  ${it.searches} ${it.title}  -> ${it.context?.slice(0, 60)}  [${new URL(it.url).hostname}]`);

const bsky = await fetchBlueskyTrends(10);
assert.ok(bsky.length > 0, 'Bluesky returned no rising trends');
bsky.forEach(checkItem);
console.log(`Bluesky: ${bsky.length} trends`);
for (const it of bsky.slice(0, 3)) console.log(`  ${it.posts} posts  ${it.title}  -> ${it.context?.slice(0, 60)}`);
// The hover panel's posts for a trend come from the trend's own feed, without signing in.
assert.match(bsky[0].feed, /^at:\/\/did:[a-z]+:[^/]+\/app\.bsky\.feed\.generator\/[^/]+$/);
const bskyPosts = await fetchBlueskyPosts(bsky[0].feed);
assert.ok(bskyPosts.length > 0 && bskyPosts.every((p) => p.by && p.paragraphs.length), JSON.stringify(bskyPosts).slice(0, 300));
console.log(`  panel for "${bsky[0].title}": ${bskyPosts.length} posts, first by ${bskyPosts[0].by}`);

// X is billed per request, so the probe only buys a real list when you hand it your key
// (X_BEARER_TOKEN). Without one it checks that a wrong key is reported in X's own words.
await assert.rejects(fetchXTrends('not-a-real-token', 'US', 10), /^Error: X trends: HTTP 401 Unauthorized$/);
if (process.env.X_BEARER_TOKEN) {
  const xLive = await fetchXTrends(process.env.X_BEARER_TOKEN, 'US', 10);
  assert.ok(xLive.length > 0, 'X returned no trends');
  xLive.forEach(checkItem);
  console.log(`X: ${xLive.length} trends (1 billed request)`);
  for (const it of xLive.slice(0, 3)) console.log(`  ${it.posts ?? '?'} posts  ${it.title}`);
} else {
  console.log('X: a wrong key is refused with HTTP 401; set X_BEARER_TOKEN to fetch a real list (costs $0.01)');
}

const hnLive = await fetchHackerNews(10);
assert.equal(hnLive.length, 10, `Hacker News returned ${hnLive.length} of 10 stories`);
hnLive.forEach(checkItem);
assert.ok(hnLive.every((it) => Number.isFinite(it.points)), 'HN story without points');
console.log(`Hacker News: ${hnLive.length} stories`);
for (const it of hnLive.slice(0, 3)) console.log(`  #${it.rank} ${it.points}pts ${it.replies}c ${it.title.slice(0, 70)}  [${it.domain ?? 'self'}]`);
const discussed = hnLive.find((it) => it.kids.length);
const comments = await fetchHnComments(discussed.kids);
assert.ok(comments.length > 0 && comments.every((c) => c.by && c.paragraphs.length), JSON.stringify(comments).slice(0, 300));
console.log(`  panel for "${discussed.title.slice(0, 50)}": ${comments.length} of ${discussed.kids.length} top comments, first by ${comments[0].by}`);

const mastoLive = await fetchMastodonLinks(10);
assert.ok(mastoLive.length > 0, 'Mastodon returned no trending links');
mastoLive.forEach(checkItem);
console.log(`Mastodon: ${mastoLive.length} links, ${mastoLive.filter((it) => it.postedAt === null).length} undated, ${mastoLive.filter((it) => it.preview.image).length} with a picture`);
for (const it of mastoLive.slice(0, 3)) console.log(`  ${it.posts} posts  ${it.title.slice(0, 70)}  [${it.domain}]`);

// Every named outlet, live: a broken or moved feed shows up here before it shows up on the ticker.
const leads = {};
for (const [key, outlet] of Object.entries(OUTLETS)) {
  const items = await fetchOutlet(outlet, 10);
  assert.ok(items.length > 0, `${key}: no headlines under a day old`);
  items.forEach(checkItem);
  leads[key] = items[0];
  const newest = Math.min(...items.map((it) => (it.postedAt == null ? Infinity : Date.now() - it.postedAt)));
  console.log(`  ${key.padEnd(16)} ${String(items.length).padStart(2)} headlines, newest ${Math.round(newest / 60_000)} min old, ${String(items.filter((it) => it.preview.image).length).padStart(2)} pictures  | ${items[0].title.slice(0, 50)}`);
}
// Article text for the hover panel, from one lead story per subject. Readability runs on the app's
// main thread, so its time is printed apart from the download. A lead can be a video or live page
// with little text, so three of the four must read as articles.
const read = [];
for (const key of ['bbc', 'npr', 'ars', 'pcgamer']) {
  const it = leads[key];
  const html = await (await get(it.url, { Accept: 'text/html' })).text();
  const t0 = performance.now();
  const a = articleBlocks(html, it.title);
  const ms = Math.round(performance.now() - t0);
  read.push(a?.words ?? 0);
  console.log(`  article ${key.padEnd(8)} ${String(a?.words ?? 0).padStart(5)} words from a ${Math.round(html.length / 1024)} KB page, extracted in ${ms} ms | ${a?.blocks[0].text.slice(0, 50) ?? 'none'}`);
}
assert.ok(read.filter((w) => w >= 100).length >= 3, `too few articles read: ${read}`);
const fetched = await fetchArticle(leads['guardian-world'].url, leads['guardian-world'].title);
assert.equal(fetched.site, 'theguardian.com');
assert.match(fetched.image ?? '', /^https:\/\//, 'Guardian article without a share picture');
console.log(`  fetchArticle guardian-world: ${fetched.words} words, ${fetched.blocks.length} blocks, picture ${fetched.image}`);
// A pasted link is checked and named from the feed itself; a page that isn't a feed is refused.
const pasted = await resolveOutlet(parseOutletRef('https://feeds.arstechnica.com/arstechnica/index'));
console.log(`pasted feed link -> "${pasted.title}"`);
assert.ok(pasted.title.length > 0);
await assert.rejects(resolveOutlet(parseOutletRef('https://www.bbc.com/news')), /not an RSS or Atom feed/);

await new Promise((res) => setTimeout(res, 1100)); // 4chan asks for >= 1 s between requests
const b = await fetchBoard(board, 10, null);
assert.ok(b.items.length > 0, `/${board}/ returned no threads`);
b.items.forEach(checkItem);
console.log(`/${board}/: ${b.items.length} threads (of ${b.threads.length}), ${b.items.filter((it) => it.preview.image).length} with a picture, last-modified ${b.lastModified}`);
for (const it of b.items.slice(0, 4)) console.log(`  #${it.rank} ${it.replies}r ${it.title.slice(0, 80)}`);

await new Promise((res) => setTimeout(res, 1100));
const again = await fetchBoard(board, 10, b);
console.log(`/${board}/ refetch with If-Modified-Since: ${again.threads === b.threads ? '304, reused cache' : 'changed, fresh data'}`);
console.log(`probe ok (${viaElectron ? 'Electron net.fetch' : 'Node fetch'})`);
