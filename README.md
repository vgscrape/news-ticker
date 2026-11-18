# News ticker

A headline ticker that stays on top of other windows. It shows the top posts of the past day from chosen subreddits, the Hacker News front page, the newest uploads from chosen YouTube channels, headlines from news, tech and games sites' own feeds (BBC, NPR, The Verge, PC Gamer, Kotaku and others), trending topics from Google Trends, Bluesky and, with your own paid API key, X, the news links trending on Mastodon, and the 4chan threads getting the most replies per hour. Clicking a headline opens it in your browser.

## Run

```
npm install
npm start
```

- Hovering pauses it, and the mouse wheel scrolls it forward.
- Rest the mouse on a headline for about a third of a second and a panel opens beside the ticker with the article or post behind it, and its picture when it has one; the wheel scrolls it. A line fills under the headline while you wait, and moving off cancels it. The panel stays while the mouse is on the headline or the panel, and closes half a second after leaving both. Its Open in browser button does what clicking the headline does. Links in the text (an article's own links, and addresses pasted into posts and comments) are underlined; clicking one opens that address in your browser.
- Right-click it, or the tray icon, for:
  - **Dismiss** (when you right-click a headline): removes it from the ticker for good.
  - **Always on top**: on by default. Turned off, other windows can cover the ticker; click the tray icon to bring it back to the front.
  - **Theme**: ten looks, listed in `DESIGN.md`.
  - **Form factor**: band across the screen, mini bar, sidebar, or widget.
  - **Scroll**: crawl sideways, or roll upward. The sidebar and widget always roll.
  - **Speed**: slow, normal, fast, or super fast (175 px/s crawl, for skimming).
  - **Position**, **Refresh now**, **Edit sources…**, and **Quit**.
- The mini bar and widget float; drag the time panel to move them.
- Headlines you haven't seen always come before ones you have, so a newly fetched headline is next on screen, and seen ones only come round again once nothing new is left. The ticker remembers what has scrolled past (and what you dismissed) for two days, so reopening it doesn't replay the same top posts, and a small square marks headlines that are new to you.
- Sources are spread evenly. Each kind of source (Reddit, news sites, YouTube, 4chan, Hacker News, each trend source) gets a share of the ticker in proportion to its headlines, subreddits take turns within Reddit's share, and one kind never shows twice in a row unless it is all that's left.
- Headlines over a day old are left out, except trends (they're about what's trending now) and NYT Most Viewed (ranked by today's readers).
- While a fullscreen game (or any fullscreen window, like a video) is in front, the ticker stops: it draws nothing and fetches nothing, and anything that came due while you played is fetched when you leave the game.
- The time panel shows when the feed last updated. If a source stops updating for 30 minutes, it says so instead (for example "Reddit 3h old"), and hovering shows the error.

## Limits

- Reddit allows one anonymous RSS request a minute. The ticker alternates one combined request for all subreddits (`r/a+b+c`, top 100 of the day) with a top-up for one subreddit that came back short in it, so busy subreddits don't crowd quiet ones out. Each subreddit refreshes about every 2½ minutes. Reddit's RSS has no vote counts; order comes from Reddit's "top of the past day".
- Hacker News comes from its official API: the front page in HN's own order, with points, refreshed every 5 minutes (one request for the list, then one per story). A headline opens its HN discussion, like Reddit's do. YC job ads are left out.
- YouTube channels come from their public RSS feeds (latest 15 uploads, with view counts), refreshed every 10 minutes. Adding a channel by @handle fetches its page once to find the channel ID.
- News sites are outlets' own RSS or Atom feeds, refreshed every 10 minutes. Thirty-four are built in by name, in three groups the sources window lists: news (`bbc`, `npr`, `guardian-world` and so on), tech (`verge`, `ars`, `techpowerup` and so on) and games (`pcgamer`, `kotaku`, `rps` and so on). Any other feed link works too. BBC News, NPR, ABC News, the Guardian's world feed and Al Jazeera are on by default. Each outlet's headlines keep the outlet's own order, which for BBC, NYT, ABC and the Guardian is editorial rather than by time. The day's limit is applied before taking the first few, so an outlet whose feed keeps old stories near the top still fills its share. CNN isn't built in (its RSS stopped updating years ago), AP has no public feed, Videocardz refuses the request, and Tom's Hardware articles barely come through as readable text.
- Trending topics come from Google Trends' public RSS (rising searches in one country; a topic opens its top related news article; off by default, since in the US it is mostly athletes' names on game days) and Bluesky's public trends API (topics marked "cooling" are left out). Both refresh every 10 minutes. Bluesky labels that API unstable, so it may change without notice. Mastodon's trending links are news articles ranked by how often people on mastodon.social shared them over the past two days (each server has its own trends; the API returns at most 20), refreshed with the other trends.
- X trends need your own X developer account: paste your app's Bearer Token (from console.x.com) into the sources window, where saving checks it with one request. X bills $0.010 per request, so the ticker asks every 30 minutes while it runs (about 2¢ an hour), reuses a list under 30 minutes old after a restart, and leaves X out of Refresh now. X lists trends for the US, UK and Japan here; any other country code gets worldwide trends. The key is stored encrypted for your Windows account (Electron's safeStorage). The free sites that republish X's trends copy the same API, and getdaytrends' terms forbid automated collection.
- 4chan's catalog API refreshes every 3 minutes, one board per second, using If-Modified-Since. Threads are ranked by their last 5 replies per hour, and a thread with no reply in the past day is left out, however old it is: long-running general threads stay busy for weeks.
- The hover panel fetches nothing until it opens. YouTube descriptions, 4chan threads (the opening post and its last 5 replies), Reddit text posts and Google Trends' related headlines come with the feeds. Articles (Reddit and HN links, news sites, Mastodon links, a Google Trends topic's top story) are fetched from the site and read with Mozilla's Readability, the code behind Firefox's reader view; only the text is shown, never the page, so no scripts or ads run. A site that refuses leaves the feed's own description, and some pages yield only a few lines. HN adds its top 3 comments (3 requests to HN's API) and a Bluesky trend its top 5 posts (1 request, no sign-in). X trends come without posts. What a panel fetched is reused for 10 minutes.
- The panel's picture is the one the post comes with on Reddit, YouTube and 4chan (a video's thumbnail, a spoilered file not at all). For an article it is the picture the page names for link previews (`og:image`), since many feeds only send a thumbnail; until the page is read, the feed's own picture stands in. Pictures load straight from the site's image server, as they would in a browser. Bluesky and X trends have none.
- Settings and the last fetched headlines are kept in `%APPDATA%\news-ticker\`.

## Checks

- `npm run probe`: fetches each kind of source live and checks the parsing and ranking, and what the hover panel reads: four outlets' lead articles (with Readability's time on each), HN comments and Bluesky posts. It runs inside Electron, because Reddit refuses Node's built-in fetch with a 403 and the app uses Electron's network stack. X is checked with a made-up key, which X refuses; set `X_BEARER_TOKEN` to fetch a real list, which costs $0.01.
- `npm run snap`: starts the app, captures the window to `snap.png`, and prints the scroll state, the measured scroll speed, that it stops for a fullscreen game (add `-- --game` to stop the run there, before the sources window takes focus), whether the sources form fits its window, and that the form refuses bad input, including a wrong X key. It also opens the hover panel the way the mouse does (dwell, holding, closing), then once for each kind of source on the ticker, prints what each drew, including its picture's size and host, and saves each one to `snap-panel-<kind>.png`. You can add `-- --form=widget --dir=roll --theme=phosphor --speed=superfast` to choose a layout and speed, `--only=hn,mastodon` to show only some kinds of source, or `--sheet` to capture all ten themes into one image. Snap runs never change your saved settings, history or cached headlines, so one can run beside your ticker.
