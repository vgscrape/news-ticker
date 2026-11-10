const form = document.getElementById('form');
const subs = document.getElementById('subreddits');
const youtube = document.getElementById('youtube');
const outlets = document.getElementById('outlets');
const knownOutlets = document.getElementById('known-outlets');
const google = document.getElementById('google');
const geo = document.getElementById('geo');
const bluesky = document.getElementById('bluesky');
const mastodon = document.getElementById('mastodon');
const x = document.getElementById('x');
const xToken = document.getElementById('xToken');
const hackerNews = document.getElementById('hackerNews');
const boards = document.getElementById('boards');
const perSource = document.getElementById('perSource');
const problems = document.getElementById('problems');
const save = form.querySelector('button');

window.ticker.getSources().then((c) => {
  subs.value = c.subreddits.join(' ');
  hackerNews.checked = c.hackerNews;
  youtube.value = c.youtube.join(' ');
  outlets.value = c.outlets.join(' ');
  for (const { group, names } of c.knownOutlets) {
    const dt = document.createElement('dt');
    dt.textContent = group;
    const dd = document.createElement('dd');
    dd.textContent = names.join(', ');
    knownOutlets.append(dt, dd);
  }
  google.checked = c.trends.google;
  geo.value = c.trends.geo;
  bluesky.checked = c.trends.bluesky;
  mastodon.checked = c.trends.mastodon;
  x.checked = c.trends.x;
  // The saved key stays in the main process; leaving this box blank keeps it.
  xToken.placeholder = c.xKeySaved ? 'Key saved. Paste a new one to replace it' : 'Bearer Token';
  boards.value = c.boards.join(' ');
  perSource.value = c.perSource;
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  // Saving can take a few seconds: each new YouTube channel and pasted feed link is fetched once.
  save.disabled = true;
  save.textContent = 'Checking new channels and feeds…';
  problems.textContent = '';
  const res = await window.ticker.saveSources({
    subreddits: subs.value,
    hackerNews: hackerNews.checked,
    youtube: youtube.value,
    outlets: outlets.value,
    trends: { google: google.checked, geo: geo.value, bluesky: bluesky.checked, mastodon: mastodon.checked, x: x.checked },
    xToken: xToken.value,
    boards: boards.value,
    perSource: perSource.value,
  });
  if (res.ok) return window.close();
  problems.textContent = res.problems.join('\n');
  save.disabled = false;
  save.textContent = 'Save sources';
});
