// Scroll engine for both directions. Items are appended at the far end as needed and removed once
// they have fully left, so a new feed slots in after whatever is showing without the view jumping.
// axis 'x' = crawl right to left; axis 'y' = roll bottom to top.
// Stepped roll (one-row windows) moves one headline into place, holds it, then moves the next.
const root = document.documentElement;
const wrap = document.getElementById('wrap');
const track = document.getElementById('track');
const stamp = document.getElementById('stamp');
const notice = document.getElementById('notice');

const FILL_AHEAD_PX = 300; // build this far past the far edge so items never pop in visibly
const MAX_DT_S = 0.1; // after a stall (sleep, hidden), resume rather than leap

// list arrives from main already ordered per source with headlines you haven't seen first.
// Within a session every headline is shown once before any repeats: shownThisPass tracks that.
let list = [];
const shownThisPass = new Set();
let repeatAt = 0; // only used when every headline is already on screen at once
let offset = 0;
let total = 0; // sum of item sizes along the axis, each measured once at append time
const sizes = [];
const ids = []; // id of each item on the track, parallel to sizes
let holdUntil = 0;
let travelled = 0; // px scrolled since load; only read by snap, to measure the real speed

let control = {
  paused: false,
  theme: 'newsroom',
  formFactor: 'band',
  direction: 'crawl',
  crawlPxS: 70,
  rollPxS: 20,
  stepPxS: 90,
  holdMs: 4000,
};
let axis = 'x';
let stepped = false;
let floating = false;
let hovering = false;
let lastT = null;

function ago(ms) {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

function span(cls, text) {
  const s = document.createElement('span');
  s.className = cls;
  if (text != null) s.textContent = text;
  return s;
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
  if (it.kind === 'mastodon') {
    // Some link cards carry no publish date; then there's no age to show.
    return `${compact(it.posts)} posts  ${it.domain}${it.postedAt != null ? `  ${ago(it.postedAt)}` : ''}`;
  }
  return `${it.replies} replies  ${ago(it.postedAt)}`;
}

// Four chip colors per theme (DESIGN.md), grouped by kind of source: HN is a vote-ranked link
// site like Reddit, news outlets are publishers like the AP and Reuters YouTube channels, and
// Mastodon's trending links sit with the other trends.
const TAG_CLASS = {
  reddit: 'reddit',
  hn: 'reddit',
  '4chan': 'chan',
  youtube: 'youtube',
  outlet: 'youtube',
  gtrends: 'trend',
  bluesky: 'trend',
  mastodon: 'trend',
};

function makeItem(it) {
  const a = document.createElement('a');
  a.className = 'item';
  a.dataset.url = it.url;
  a.title = it.context ? `${it.title}
${it.context}` : it.title;
  const tag = span(`tag ${TAG_CLASS[it.kind]}`, it.source);
  // Marker: you have never had this headline on screen before (main keeps that history across restarts).
  const fresh = it.unseen ? span('fresh') : null;
  const hl = span('hl', it.title);
  // Trending topics are bare phrases ("cfp"); the context line says what the story is.
  const context = it.context ? span('context', it.context) : null;
  const meta = span('meta', metaText(it));
  if (body().classList.contains('lines-many')) {
    // Tall layout: source, marker and age on a line above the wrapped headline.
    const line1 = document.createElement('div');
    line1.className = 'line1';
    line1.append(...[tag, fresh, meta].filter(Boolean));
    a.append(...[line1, hl, context].filter(Boolean));
  } else {
    a.append(...[tag, fresh, hl, context, meta].filter(Boolean));
  }
  return a;
}

function body() {
  return document.body;
}

function viewSize() {
  return axis === 'x' ? wrap.clientWidth : wrap.clientHeight;
}

function nextItem() {
  const onTrack = new Set(ids);
  let it = list.find((x) => !shownThisPass.has(x.id) && !onTrack.has(x.id));
  if (it) return it;
  // Pass complete: start the next one, still skipping what's already on screen.
  shownThisPass.clear();
  for (const id of ids) shownThisPass.add(id);
  it = list.find((x) => !shownThisPass.has(x.id));
  if (it) return it;
  // So few headlines that all of them fit on screen at once: repeat them in order.
  return list[repeatAt++ % list.length];
}

function fill() {
  const need = viewSize() + FILL_AHEAD_PX;
  while (list.length && offset + total < need) {
    const it = nextItem();
    shownThisPass.add(it.id);
    window.ticker.shown(it.id);
    const el = makeItem(it);
    track.append(el);
    const s = axis === 'x' ? el.offsetWidth : el.offsetHeight;
    sizes.push(s);
    ids.push(it.id);
    total += s;
  }
}

function dropPassed() {
  while (sizes.length && offset + sizes[0] <= 0) {
    const s = sizes.shift();
    ids.shift();
    offset += s;
    total -= s;
    track.firstElementChild.remove();
  }
}

function advance(dt, now) {
  if (control.paused || hovering) return;
  if (!stepped) {
    const px = (axis === 'x' ? control.crawlPxS : control.rollPxS) * dt;
    offset -= px;
    travelled += px;
    return;
  }
  if (now < holdUntil || !sizes.length) return;
  offset -= control.stepPxS * dt;
  travelled += control.stepPxS * dt;
  if (offset <= -sizes[0]) {
    // Land exactly on the boundary so the next headline sits square in the row while it holds.
    offset = -sizes[0];
    holdUntil = now + control.holdMs;
  }
}

function frame(t) {
  const dt = lastT == null ? 0 : Math.min((t - lastT) / 1000, MAX_DT_S);
  lastT = t;
  advance(dt, t);
  dropPassed();
  fill();
  track.style.transform = axis === 'x' ? `translate3d(${offset}px,0,0)` : `translate3d(0,${offset}px,0)`;
  requestAnimationFrame(frame);
}

// Clear the track and lay it out again: needed whenever layout, theme or window size changes,
// because every stored size was measured under the old ones.
function rebuild() {
  // What was on screen goes back in the queue, so a theme or layout switch doesn't skip it.
  for (const id of ids) shownThisPass.delete(id);
  track.replaceChildren();
  sizes.length = 0;
  ids.length = 0;
  total = 0;
  offset = 0;
  holdUntil = performance.now() + (stepped ? control.holdMs : 0);
}

function applyControl(c) {
  control = c;
  const lines = c.formFactor === 'band' || c.formFactor === 'mini' ? 'lines-one' : 'lines-many';
  axis = c.direction === 'crawl' ? 'x' : 'y';
  stepped = c.direction === 'roll' && lines === 'lines-one';
  floating = c.formFactor === 'widget' || c.formFactor === 'mini';
  root.dataset.theme = c.theme;
  body().className = `ff-${c.formFactor} dir-${c.direction} ${lines}${floating ? ' floating' : ''}`;
  rebuild();
}

function hoursMins(min) {
  return min < 60 ? `${min}m` : `${Math.round(min / 60)}h`;
}

function showStamp(p) {
  // A source that stopped updating must show here, not hide behind another source's fresh time.
  if (p.stale.length) {
    const [first, ...rest] = p.stale;
    stamp.textContent = `${first.label} ${hoursMins(first.ageMin)} old${rest.length ? ` +${rest.length}` : ''}`;
  } else if (p.updatedAt) {
    const d = new Date(p.updatedAt);
    stamp.textContent = `Updated ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  } else {
    stamp.textContent = 'Fetching';
  }
  const lines = p.stale.map((x) => `${x.label}: last updated ${hoursMins(x.ageMin)} ago`);
  lines.push(...p.errors.map((e) => e.message));
  if (p.waiting.length) lines.push(`Not fetched yet: ${p.waiting.join(', ')}`);
  if (floating) lines.push('Drag here to move');
  stamp.title = lines.join('\n');
}

window.ticker.onFeed((p) => {
  list = p.items;
  if (p.restart) {
    // Refresh now: start a fresh pass so new headlines come straight in.
    shownThisPass.clear();
    rebuild();
  }
  notice.textContent = list.length ? '' : `Waiting for ${p.waiting.join(', ') || 'feeds'}…`;
  showStamp(p);
});

window.ticker.onControl(applyControl);

// Fonts swap in after first layout and change every item's size; the window can be resized by a
// form-factor switch or a display change. Both invalidate the stored sizes.
document.fonts.addEventListener('loadingdone', rebuild);
window.addEventListener('resize', rebuild);

wrap.addEventListener('mouseenter', () => { hovering = true; });
wrap.addEventListener('mouseleave', () => { hovering = false; });
wrap.addEventListener('wheel', (e) => {
  // Scrub forward only: passed items are already removed from the track.
  offset -= Math.max(0, e.deltaY + e.deltaX) * 0.6;
  if (stepped) holdUntil = 0;
});
track.addEventListener('click', (e) => {
  const item = e.target.closest('.item');
  if (item) window.ticker.open(item.dataset.url);
});
window.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  window.ticker.menu();
});

// Floating form factors move by dragging the stamp. Done by hand over IPC because the window
// never takes focus, and pointer capture keeps the drag alive when the cursor outruns the window.
let drag = null;
stamp.addEventListener('pointerdown', (e) => {
  if (!floating || e.button !== 0) return;
  stamp.setPointerCapture(e.pointerId);
  drag = { x: e.screenX, y: e.screenY };
  window.ticker.dragStart();
});
stamp.addEventListener('pointermove', (e) => {
  if (drag) window.ticker.dragMove(e.screenX - drag.x, e.screenY - drag.y);
});
stamp.addEventListener('pointerup', () => {
  if (!drag) return;
  drag = null;
  window.ticker.dragEnd();
});

// Read by `npm run snap` to report scroll state as numbers.
window.tickerDebug = () => ({
  theme: root.dataset.theme,
  stamp: stamp.textContent,
  layout: body().className,
  axis,
  stepped,
  listLength: list.length,
  shownThisPass: shownThisPass.size,
  unseenInList: list.filter((x) => x.unseen).length,
  firstOnTrack: ids.slice(0, 3),
  onTrack: sizes.length,
  offset: Math.round(offset),
  travelled,
  total,
  view: viewSize(),
  firstSize: sizes[0] ?? null,
  font: document.fonts.check(`16px ${getComputedStyle(root).getPropertyValue('--face').split(',')[0]}`),
});

requestAnimationFrame(frame);
