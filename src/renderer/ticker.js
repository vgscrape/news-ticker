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

// list arrives from main already mixed across sources, with every headline you haven't seen ahead
// of every one you have, so a newly fetched headline is the next one picked.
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

// Hover panel. Resting the mouse on a headline for DWELL_MS fills a line under it, then asks main
// to open its panel. 350 ms, asked for after 1.5 s (and the design doc's 3 s before it) felt slow in
// use. Hovering holds the crawl, so a mouse left at rest still settles on one headline.
const DWELL_MS = 350;
root.style.setProperty('--dwell-ms', `${DWELL_MS}ms`);
let overId = null; // headline under the mouse
let dwellEl = null;
let dwellTimer = null;
let previewOpen = null; // id whose panel is open; the ticker holds still while it is

// metaText, TAG_CLASS and span come from headline.js, which the hover panel shares.
function makeItem(it) {
  const a = document.createElement('a');
  a.className = it.id === previewOpen ? 'item previewing' : 'item';
  a.dataset.id = it.id;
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

// A dismissed headline leaves at once and the ones after it close up. If it was the leading one,
// the next starts square at the edge (and holds there in a one-row roll) rather than half cut off.
function removeFromTrack(id) {
  if (dwellEl?.dataset.id === id) cancelDwell();
  for (let i = ids.length - 1; i >= 0; i--) {
    if (ids[i] !== id) continue;
    track.children[i].remove();
    total -= sizes[i];
    sizes.splice(i, 1);
    ids.splice(i, 1);
    if (i === 0) {
      offset = 0;
      if (stepped) holdUntil = performance.now() + control.holdMs;
    }
  }
}

function dropPassed() {
  while (sizes.length && offset + sizes[0] <= 0) {
    const s = sizes.shift();
    ids.shift();
    offset += s;
    total -= s;
    if (track.firstElementChild === dwellEl) cancelDwell();
    track.firstElementChild.remove();
  }
}

function advance(dt, now) {
  if (control.paused || hovering || previewOpen) return;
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

let frames = 0; // read by snap, to tell a held ticker from a stopped animation loop
// A fullscreen game is in front (main watches for it): the loop stops outright rather than holding,
// so the ticker draws nothing until the game goes. lastT resets so it resumes without a jump.
let gaming = false;
let looping = true;
window.ticker.onGaming((on) => {
  gaming = on;
  if (on || looping) return;
  looping = true;
  lastT = null;
  requestAnimationFrame(frame);
});
function frame(t) {
  if (gaming) {
    looping = false;
    return;
  }
  frames++;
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
  cancelDwell();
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
window.ticker.onDismiss((id) => {
  list = list.filter((x) => x.id !== id);
  removeFromTrack(id);
});

// Fonts swap in after first layout and change every item's size; the window can be resized by a
// form-factor switch or a display change. Both invalidate the stored sizes.
document.fonts.addEventListener('loadingdone', rebuild);
window.addEventListener('resize', rebuild);

function cancelDwell() {
  clearTimeout(dwellTimer);
  dwellTimer = null;
  dwellEl?.classList.remove('dwell');
  dwellEl = null;
}

function startDwell(el) {
  cancelDwell();
  if (el.dataset.id === previewOpen) return;
  dwellEl = el;
  el.classList.add('dwell');
  dwellTimer = setTimeout(() => {
    const r = el.getBoundingClientRect();
    window.ticker.dwell(el.dataset.id, { left: r.left, top: r.top });
  }, DWELL_MS);
}

// main decides when the panel closes, from where the mouse is: on this headline, on the panel, or neither.
function setOver(el) {
  const id = el?.dataset.id ?? null;
  if (id === overId) return;
  overId = id;
  window.ticker.over(id);
  if (el) startDwell(el);
  else cancelDwell();
}

window.ticker.onPreviewOpen((id) => {
  previewOpen = id;
  for (const el of track.children) el.classList.toggle('previewing', el.dataset.id === id);
  if (dwellEl?.dataset.id === id) cancelDwell();
});

wrap.addEventListener('mouseenter', () => {
  hovering = true;
  window.ticker.hover();
});
wrap.addEventListener('mouseleave', () => {
  hovering = false;
  setOver(null);
});
// main saw the cursor outside the ticker while this window still thought it was inside.
window.ticker.onHoverClear(() => {
  hovering = false;
  setOver(null);
});
// mousemove rather than mouseover: after a wheel scrub the mouse may still be inside the same
// element, which fires no mouseover, and the new headline under it must still be found.
wrap.addEventListener('mousemove', (e) => setOver(e.target.closest('.item')));
wrap.addEventListener('wheel', (e) => {
  // Scrub forward only: passed items are already removed from the track.
  offset -= Math.max(0, e.deltaY + e.deltaX) * 0.6;
  if (stepped) holdUntil = 0;
  // The headline under the mouse has moved on; the next mouse move finds the new one.
  setOver(null);
});
track.addEventListener('click', (e) => {
  const item = e.target.closest('.item');
  if (!item) return;
  cancelDwell();
  window.ticker.open(item.dataset.url);
});
window.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  cancelDwell();
  window.ticker.menu(e.target.closest('.item')?.dataset.id ?? null);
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
  dwellMs: DWELL_MS,
  dwelling: dwellEl?.dataset.id ?? null,
  previewOpen,
  hovering,
  paused: control.paused,
  gaming,
  looping,
  frames,
  font: document.fonts.check(`16px ${getComputedStyle(root).getPropertyValue('--face').split(',')[0]}`),
});

requestAnimationFrame(frame);
