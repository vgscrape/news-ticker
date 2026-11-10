// The hover panel draws what main sends: a headline's own text, the article read from its page,
// and comments or posts. Everything is set as text; nothing from a feed or page becomes HTML.
// metaText, TAG_CLASS and span come from headline.js.
const root = document.documentElement;
const scroller = document.getElementById('scroller');
const tag = document.getElementById('tag');
const meta = document.getElementById('meta');
const title = document.getElementById('title');
const context = document.getElementById('context');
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

// Consecutive list items share one list, as they did on the page.
function drawBlocks(parent, blocks) {
  let list = null;
  for (const b of blocks) {
    if (b.type === 'item') {
      if (!list) parent.append((list = el('ul')));
      list.append(el('li', null, b.text));
      continue;
    }
    list = null;
    if (b.type === 'heading') parent.append(el('h3', null, b.text));
    else if (b.type === 'quote') parent.append(el('blockquote', null, b.text));
    else if (b.type === 'code') parent.append(el('pre', null, b.text));
    else parent.append(el('p', null, b.text));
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
    for (const p of e.paragraphs) entry.append(el('p', null, p));
    sec.append(entry);
  }
  return sec;
}

window.ticker.onPreview((p) => {
  // Main re-sends the whole view as each part arrives; the reader keeps their place.
  const keep = current?.item.id === p.item.id ? scroller.scrollTop : 0;
  current = p;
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
  chars: sectionsEl.textContent.length,
  status: status.textContent,
  scrolls: scroller.scrollHeight > scroller.clientHeight,
  bodyFont: getComputedStyle(sectionsEl.querySelector('p') ?? document.body).fontFamily.split(',')[0],
});
