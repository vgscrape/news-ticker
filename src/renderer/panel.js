// The hover panel draws what main sends: a headline's own text, the article read from its page,
// and comments or posts. Everything is set as text; nothing from a feed or page becomes HTML.
// metaText, TAG_CLASS and span come from headline.js.
const root = document.documentElement;
const scroller = document.getElementById('scroller');
const tag = document.getElementById('tag');
const meta = document.getElementById('meta');
const title = document.getElementById('title');
const context = document.getElementById('context');
const image = document.getElementById('image');
const sectionsEl = document.getElementById('sections');
const status = document.getElementById('status');
const openBtn = document.getElementById('open');

let current = null;

function el(name, cls, text) {
  const e = document.createElement(name);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// Text with its links ([{start, end, href}] from main) as text nodes and link spans. A span, not an
// <a href>, so a click can never navigate the panel itself; main opens the address in the browser.
function textEl(name, cls, text, links) {
  const e = el(name, cls);
  let at = 0;
  for (const l of links ?? []) {
    if (l.start > at) e.append(text.slice(at, l.start));
    const a = el('span', 'link', text.slice(l.start, l.end));
    a.dataset.href = l.href;
    a.title = l.href;
    e.append(a);
    at = l.end;
  }
  e.append(text.slice(at));
  return e;
}

const BLOCK_TAG = { heading: 'h3', quote: 'blockquote', code: 'pre', item: 'li' };

// Consecutive list items share one list, as they did on the page.
function drawBlocks(parent, blocks) {
  let list = null;
  for (const b of blocks) {
    const e = textEl(BLOCK_TAG[b.type] ?? 'p', null, b.text, b.links);
    if (b.type === 'item') {
      if (!list) parent.append((list = el('ul')));
      list.append(e);
      continue;
    }
    list = null;
    parent.append(e);
  }
}

function drawSection(s) {
  const sec = el('section');
  if (s.heading) sec.append(el('h2', null, s.heading));
  if (s.note) sec.append(el('p', 'note', s.note));
  if (s.blocks) drawBlocks(sec, s.blocks);
  for (const e of s.entries ?? []) {
    const entry = el('div', 'entry');
    if (e.by) entry.append(el('div', 'by', e.by));
    e.paragraphs.forEach((p, i) => entry.append(textEl('p', null, p, e.links?.[i])));
    sec.append(entry);
  }
  return sec;
}

// The picture's box is reserved as soon as there is an address, so the text below doesn't jump when
// it arrives. Within one headline a new address (the page's picture replacing the feed's) loads
// behind the one showing, because an <img> keeps its current picture until the next has loaded.
// Another headline's panel clears it first, so the last picture never shows under a new title.
let failed = null; // an address that wouldn't load is left out until it changes
function showImage(url, sameItem) {
  if (!sameItem) image.removeAttribute('src');
  if (!url || url === failed) {
    image.hidden = true;
    image.removeAttribute('src');
    return;
  }
  image.hidden = false;
  if (image.getAttribute('src') !== url) image.src = url;
}
image.addEventListener('error', () => {
  failed = image.getAttribute('src');
  image.hidden = true;
});

window.ticker.onPreview((p) => {
  // Main re-sends the whole view as each part arrives; the reader keeps their place.
  const same = current?.item.id === p.item.id;
  const keep = same ? scroller.scrollTop : 0;
  current = p;
  root.dataset.kind = p.item.kind;
  showImage(p.image, same);
  root.dataset.theme = p.theme;
  tag.className = `tag ${TAG_CLASS[p.item.kind]}`;
  tag.textContent = p.item.source;
  meta.textContent = metaText(p.item);
  title.textContent = p.item.title;
  context.textContent = p.item.context ?? '';
  sectionsEl.replaceChildren(...p.sections.map(drawSection));
  status.textContent = p.status;
  status.title = p.status;
  scroller.scrollTop = keep;
  window.ticker.drawn(p.item.id);
});

sectionsEl.addEventListener('click', (e) => {
  const link = e.target.closest('.link');
  if (link) window.ticker.openLink(link.dataset.href);
});

openBtn.addEventListener('click', () => {
  if (current) window.ticker.open(current.item.url);
});

root.addEventListener('mouseenter', () => window.ticker.overPanel(true));
root.addEventListener('mouseleave', () => window.ticker.overPanel(false));
window.addEventListener('contextmenu', (e) => e.preventDefault());

// Read by `npm run snap` to report what the panel drew as numbers.
window.panelDebug = () => ({
  id: current?.item.id ?? null,
  theme: root.dataset.theme,
  sections: [...sectionsEl.children].map((s) => s.querySelector('h2')?.textContent ?? 'text'),
  paragraphs: sectionsEl.querySelectorAll('p, li, h3, blockquote, pre').length,
  links: sectionsEl.querySelectorAll('.link').length,
  chars: sectionsEl.textContent.length,
  status: status.textContent,
  image: image.hidden ? null : { src: image.src, loaded: image.complete && image.naturalWidth > 0, w: image.naturalWidth, h: image.naturalHeight },
  scrolls: scroller.scrollHeight > scroller.clientHeight,
  bodyFont: getComputedStyle(sectionsEl.querySelector('p') ?? document.body).fontFamily.split(',')[0],
});
