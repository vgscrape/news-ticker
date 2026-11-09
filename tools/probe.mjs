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
  fetchHackerNews,
  parseHnStories,
  fetchMastodonLinks,
  parseMastodonLinks,
  fetchBoard,
  rankThreads,
  interleave,
  stripHtml,
} = require('../src/feeds.js');

const sub = process.argv[2] ?? 'worldnews';
const board = process.argv[3] ?? 'news';

function checkItem(it) {
  assert.ok(it.title && typeof it.title === 'string', `title missing on ${it.id}`);
  assert.ok(!/<[a-z]/i.test(it.title), `html left in title: ${it.title}`);
  assert.ok(/^https:\/\//.test(it.url), `bad url ${it.url}`);
  // Mastodon link cards may have no publish date; every other source always has a time.
  const undated = it.kind === 'mastodon' && it.postedAt === null;
  assert.ok(undated || Number.isFinite(it.postedAt), `bad postedAt on ${it.id}`);
}

// Offline checks first, so a network failure still tells us the parsers are right.
assert.equal(stripHtml('Joe&#039;s <b>post</b><br>line<wbr>two &amp; more'), "Joe's post linetwo & more");
const now = 1_800_000_000_000;
const ranked = rankThreads('x', [
  { no: 1, time: now / 1000 - 36000, replies: 300, sub: 'old and big' },       // 30/h
  { no: 2, time: now / 1000 - 3600, replies: 60, sub: 'young and fast' },      // 60/h
  { no: 3, time: now / 1000 - 60, replies: 4, sub: 'too few replies' },
  { no: 4, time: now / 1000 - 60, replies: 900, sub: 'sticky', sticky: 1 },
], 10, now);
assert.deepEqual(ranked.map((r) => r.title), ['young and fast', 'old and big']);
assert.deepEqual(interleave([[1, 2, 3], ['a']]), [1, 'a', 2, 3]);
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
console.log(`r/${sub}: ${r.length} posts`);
for (const it of r.slice(0, 4)) console.log(`  #${it.rank} ${it.title.slice(0, 80)}  [${it.domain ?? 'self'}]`);

const channel = await resolveYoutubeChannel(parseYoutubeRef('@AssociatedPress'));
assert.match(channel.id, /^UC[A-Za-z0-9_-]{22}$/);
const yt = await fetchYoutube(channel, 10);
assert.ok(yt.length > 0, `${channel.title} feed was empty`);
yt.forEach(checkItem);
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

const hnLive = await fetchHackerNews(10);
assert.equal(hnLive.length, 10, `Hacker News returned ${hnLive.length} of 10 stories`);
hnLive.forEach(checkItem);
assert.ok(hnLive.every((it) => Number.isFinite(it.points)), 'HN story without points');
console.log(`Hacker News: ${hnLive.length} stories`);
for (const it of hnLive.slice(0, 3)) console.log(`  #${it.rank} ${it.points}pts ${it.replies}c ${it.title.slice(0, 70)}  [${it.domain ?? 'self'}]`);

const mastoLive = await fetchMastodonLinks(10);
assert.ok(mastoLive.length > 0, 'Mastodon returned no trending links');
mastoLive.forEach(checkItem);
console.log(`Mastodon: ${mastoLive.length} links, ${mastoLive.filter((it) => it.postedAt === null).length} undated`);
for (const it of mastoLive.slice(0, 3)) console.log(`  ${it.posts} posts  ${it.title.slice(0, 70)}  [${it.domain}]`);

await new Promise((res) => setTimeout(res, 1100)); // 4chan asks for >= 1 s between requests
const b = await fetchBoard(board, 10, null);
assert.ok(b.items.length > 0, `/${board}/ returned no threads`);
b.items.forEach(checkItem);
console.log(`/${board}/: ${b.items.length} threads (of ${b.threads.length}), last-modified ${b.lastModified}`);
for (const it of b.items.slice(0, 4)) console.log(`  #${it.rank} ${it.replies}r ${it.title.slice(0, 80)}`);

await new Promise((res) => setTimeout(res, 1100));
const again = await fetchBoard(board, 10, b);
console.log(`/${board}/ refetch with If-Modified-Since: ${again.threads === b.threads ? '304, reused cache' : 'changed, fresh data'}`);
console.log(`probe ok (${viaElectron ? 'Electron net.fetch' : 'Node fetch'})`);
