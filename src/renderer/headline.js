// How a headline's source and numbers are written, shared by the ticker and the hover panel.
// Loaded as a plain script before either window's own script, which reads these names.

function ago(ms) {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

function compact(n) {
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}K`;
  return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)}M`;
}

function metaText(it) {
  if (it.kind === 'reddit') return `${it.domain ? `${it.domain}  ` : ''}${ago(it.postedAt)}`;
  if (it.kind === 'hn') return `${it.points} points  ${it.domain ? `${it.domain}  ` : ''}${ago(it.postedAt)}`;
  if (it.kind === 'youtube') return `${it.views != null ? `${compact(it.views)} views  ` : ''}${ago(it.postedAt)}`;
  // The tag already names the outlet; a feed without dates leaves no age to show.
  if (it.kind === 'outlet') return it.postedAt != null ? ago(it.postedAt) : '';
  if (it.kind === 'gtrends') return `${it.searches ? `${it.searches} searches  ` : ''}${ago(it.postedAt)}`;
  if (it.kind === 'bluesky') return `${it.posts != null ? `${compact(it.posts)} posts  ` : ''}${ago(it.postedAt)}`;
  // X gives no start time for a trend, and leaves out the post count on some.
  if (it.kind === 'x') return it.posts != null ? `${compact(it.posts)} posts` : '';
  if (it.kind === 'mastodon') {
    // Some link cards carry no publish date; then there's no age to show.
    return `${compact(it.posts)} posts  ${it.domain}${it.postedAt != null ? `  ${ago(it.postedAt)}` : ''}`;
  }
  // 4chan: when the thread last moved, since long-running threads are ranked by recent replies.
  return it.activeAt != null ? `${it.replies} replies  last ${ago(it.activeAt)}` : `${it.replies} replies  ${ago(it.postedAt)}`;
}

// Four chip colors per theme (DESIGN.md), grouped by kind of source: HN is a vote-ranked link
// site like Reddit, news outlets are publishers like the AP and Reuters YouTube channels, and
// Mastodon's trending links and X's trends sit with the other trends.
const TAG_CLASS = {
  reddit: 'reddit',
  hn: 'reddit',
  '4chan': 'chan',
  youtube: 'youtube',
  outlet: 'youtube',
  gtrends: 'trend',
  bluesky: 'trend',
  mastodon: 'trend',
  x: 'trend',
};

function span(cls, text) {
  const s = document.createElement('span');
  s.className = cls;
  if (text != null) s.textContent = text;
  return s;
}
