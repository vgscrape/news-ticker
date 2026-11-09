// Scroll engine for both directions. Items are appended at the far end as needed and removed once
// they have fully left, so a new feed slots in after whatever is showing without the view jumping.
// axis 'x' = crawl right to left; axis 'y' = roll bottom to top.
// Stepped roll (one-row windows) moves one headline into place, holds it, then moves the next.
const root = document.documentElement;
const wrap = document.getElementById('wrap');
const track = document.getElementById('track');
const stamp = document.getElementById('stamp');
const notice = document.getElementById('notice');

const FRESH_FOR_MS = 15 * 60_000; // how long a newly arrived headline keeps its marker
const FILL_AHEAD_PX = 300; // build this far past the far edge so items never pop in visibly
const MAX_DT_S = 0.1; // after a stall (sleep, hidden), resume rather than leap

let list = [];
let cursor = 0;
let lastAppendedId = null;
let offset = 0;
let total = 0; // sum of item sizes along the axis, each measured once at append time
const sizes = [];
let holdUntil = 0;
let frontId = null; // headline at the front of the view, kept across rebuilds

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

const baselined = new Set();
const seen = new Set();
const freshUntil = new Map();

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
  if (it.kind === 'youtube') return `${it.views != null ? `${compact(it.views)} views  ` : ''}${ago(it.postedAt)}`;
  if (it.kind === 'gtrends') return `${it.searches ? `${it.searches} searches  ` : ''}${ago(it.postedAt)}`;
  if (it.kind === 'bluesky') return `${it.posts != null ? `${compact(it.posts)} posts  ` : ''}${ago(it.postedAt)}`;
  return `${it.replies} replies  ${ago(it.postedAt)}`;
}

const TAG_CLASS = { reddit: 'reddit', '4chan': 'chan', youtube: 'youtube', gtrends: 'trend', bluesky: 'trend' };

function makeItem(it) {
  const a = document.createElement('a');
  a.className = 'item';
  a.dataset.url = it.url;
  a.title = it.context ? `${it.title}
${it.context}` : it.title;
  const tag = span(`tag ${TAG_CLASS[it.kind]}`, it.source);
  const fresh = (freshUntil.get(it.id) ?? 0) > Date.now() ? span('fresh') : null;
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

function fill() {
  const need = viewSize() + FILL_AHEAD_PX;
  while (list.length && offset + total < need) {
    const it = list[cursor % list.length];
    cursor = (cursor + 1) % list.length;
    lastAppendedId = it.id;
    const el = makeItem(it);
    track.append(el);
    const s = axis === 'x' ? el.offsetWidth : el.offsetHeight;
    sizes.push(s);
    total += s;
  }
}

function dropPassed() {
  while (sizes.length && offset + sizes[0] <= 0) {
    const s = sizes.shift();
    offset += s;
    total -= s;
    track.firstElementChild.remove();
  }
}

function advance(dt, now) {
  if (control.paused || hovering) return;
  if (!stepped) {
    offset -= (axis === 'x' ? control.crawlPxS : control.rollPxS) * dt;
    return;
  }
  if (now < holdUntil || !sizes.length) return;
  offset -= control.stepPxS * dt;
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
  track.replaceChildren();
  sizes.length = 0;
  total = 0;
  offset = 0;
  holdUntil = performance.now() + (stepped ? control.holdMs : 0);
  // Start from the headline that was at the front, not wherever the queue had got to.
  const front = list.findIndex((it) => it.id === frontId);
  if (front >= 0) cursor = front;
}

function rememberFront() {
  const first = track.firstElementChild;
  const idx = first ? list.findIndex((it) => it.url === first.dataset.url) : -1;
  frontId = idx >= 0 ? list[idx].id : null;
}

function applyControl(c) {
  control = c;
  const lines = c.formFactor === 'band' || c.formFactor === 'mini' ? 'lines-one' : 'lines-many';
  axis = c.direction === 'crawl' ? 'x' : 'y';
  stepped = c.direction === 'roll' && lines === 'lines-one';
  floating = c.formFactor === 'widget' || c.formFactor === 'mini';
  root.dataset.theme = c.theme;
  body().className = `ff-${c.formFactor} dir-${c.direction} ${lines}${floating ? ' floating' : ''}`;
  rememberFront();
  rebuild();
}

function showStamp(p) {
  if (p.updatedAt) {
    const d = new Date(p.updatedAt);
    stamp.textContent = `Updated ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  } else {
    stamp.textContent = 'Fetching';
  }
  const lines = p.errors.map((e) => e.message);
  if (p.waiting.length) lines.push(`Not fetched yet: ${p.waiting.join(', ')}`);
  if (floating) lines.push('Drag here to move');
  stamp.title = lines.join('\n');
}

window.ticker.onFeed((p) => {
  const now = Date.now();
  const sourcesNow = new Set();
  for (const it of p.items) {
    // Each source's first appearance is its baseline; only later arrivals in it count as new.
    if (!seen.has(it.id) && baselined.has(it.source)) freshUntil.set(it.id, now + FRESH_FOR_MS);
    seen.add(it.id);
    sourcesNow.add(it.source);
  }
  for (const s of sourcesNow) baselined.add(s);
  // Carry on from the headline after the last one queued, so a refresh doesn't restart the loop.
  const at = p.items.findIndex((it) => it.id === lastAppendedId);
  cursor = at >= 0 ? (at + 1) % p.items.length : p.items.length ? cursor % p.items.length : 0;
  list = p.items;
  notice.textContent = list.length ? '' : `Waiting for ${p.waiting.join(', ') || 'feeds'}…`;
  showStamp(p);
});

window.ticker.onControl(applyControl);

// Fonts swap in after first layout and change every item's size; the window can be resized by a
// form-factor switch or a display change. Both invalidate the stored sizes.
document.fonts.addEventListener('loadingdone', () => { rememberFront(); rebuild(); });
window.addEventListener('resize', () => { rememberFront(); rebuild(); });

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
  layout: body().className,
  axis,
  stepped,
  listLength: list.length,
  onTrack: sizes.length,
  offset: Math.round(offset),
  total,
  view: viewSize(),
  firstSize: sizes[0] ?? null,
  font: document.fonts.check(`16px ${getComputedStyle(root).getPropertyValue('--face').split(',')[0]}`),
});

requestAnimationFrame(frame);
