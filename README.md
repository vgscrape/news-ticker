# News ticker

A headline ticker that stays on top of other windows. It shows the top posts of the past day from chosen subreddits, the Hacker News front page, the newest uploads from chosen YouTube channels, headlines from news outlets' own feeds (BBC, NPR, the Guardian and others), trending topics from Google Trends and Bluesky, the news links trending on Mastodon, and the 4chan threads getting the most replies per hour. Clicking a headline opens it in your browser.

## Run

```
npm install
npm start
```

- Hovering pauses it, and the mouse wheel scrolls it forward.
- Right-click it, or the tray icon, for:
  - **Theme**: ten looks, listed in `DESIGN.md`.
  - **Form factor**: band across the screen, mini bar, sidebar, or widget.
  - **Scroll**: crawl sideways, or roll upward. The sidebar and widget always roll.
  - **Speed**: slow, normal, fast, or super fast (175 px/s crawl, for skimming).
  - **Position**, **Refresh now**, **Edit sources…**, and **Quit**.
- The mini bar and widget float; drag the time panel to move them.
- Headlines you haven't seen come first. The ticker remembers what has scrolled past for two days, so reopening it doesn't replay the same top posts, and a small square marks headlines that are new to you.
- The time panel shows when the feed last updated. If a source stops updating for 30 minutes, it says so instead (for example "Reddit 3h old"), and hovering shows the error.

## Limits

- Reddit allows one anonymous RSS request a minute. The ticker alternates one combined request for all subreddits (`r/a+b+c`, top 100 of the day) with a top-up for one subreddit that came back short in it, so busy subreddits don't crowd quiet ones out. Each subreddit refreshes about every 2½ minutes. Reddit's RSS has no vote counts; order comes from Reddit's "top of the past day".
- Hacker News comes from its official API: the front page in HN's own order, with points, refreshed every 5 minutes (one request for the list, then one per story). A headline opens its HN discussion, like Reddit's do. YC job ads are left out.
- YouTube channels come from their public RSS feeds (latest 15 uploads, with view counts), refreshed every 10 minutes. Adding a channel by @handle fetches its page once to find the channel ID.
- News sites are outlets' own RSS or Atom feeds, refreshed every 10 minutes. Sixteen are built in by name (`bbc`, `npr`, `guardian-world` and so on; the sources window lists them), and any other feed link works too. BBC News, NPR, ABC News, the Guardian's world feed and Al Jazeera are on by default. Each outlet's headlines keep the outlet's own order, which for BBC, NYT, ABC and the Guardian is editorial rather than by time. Headlines over 2 days old are left out, except on NYT Most Viewed, which is ranked by readers. CNN isn't built in (its RSS stopped updating years ago) and AP has no public feed.
- Trending topics come from Google Trends' public RSS (rising searches in one country; a topic opens its top related news article) and Bluesky's public trends API (topics marked "cooling" are left out). Both refresh every 10 minutes. Bluesky labels that API unstable, so it may change without notice. Mastodon's trending links are news articles ranked by how often people on mastodon.social shared them over the past two days (each server has its own trends; the API returns at most 20), refreshed with the other trends. X/Twitter trends aren't included: X's API is paid, and the sites that republish its trends forbid automated collection.
- 4chan's catalog API refreshes every 3 minutes, one board per second, using If-Modified-Since.
- Settings and the last fetched headlines are kept in `%APPDATA%\news-ticker\`.

## Checks

- `npm run probe`: fetches each kind of source live and checks the parsing and ranking. It runs inside Electron, because Reddit refuses Node's built-in fetch with a 403 and the app uses Electron's network stack.
- `npm run snap`: starts the app, captures the window to `snap.png`, and prints the scroll state, the measured scroll speed, and whether the sources form fits its window. You can add `-- --form=widget --dir=roll --theme=phosphor --speed=superfast` to choose a layout and speed, `--only=hn,mastodon` to show only some kinds of source, or `--sheet` to capture all ten themes into one image. Snap runs never change your saved settings.
