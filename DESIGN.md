# Design

A headline display that sits over other windows all day: calm, dense, never flashing. Every theme is taken from a real ticker or news surface, and every theme leads each headline with a source tag, so you can tell Reddit, YouTube, trending topics and 4chan apart at a glance. Each theme picks its four tag colors to stay distinct from one another inside that theme. Newer sources join the group they belong to rather than adding a fifth color: Hacker News takes the Reddit chip (both are vote-ranked link sites, and HN's own orange is Reddit's in Newsroom), news outlets take the YouTube chip (both are publishers: the default channels are AP and Reuters), and Mastodon's trending links and X's trends take the trending chip.

## Themes

The values are in `src/renderer/themes.css`; the menu order is in `src/themes.js`. All themes set the same variables (`--band`, `--text`, `--hl`, `--muted`, `--reddit-bg/fg`, `--yt-bg/fg`, `--trend-bg/fg`, `--chan-bg/fg`, `--fresh`, `--stamp-bg/fg`, `--rule`, `--face`, sizes, `--case`, `--radius`, `--glow`, `--overlay`).

| Theme | Taken from | Face | Signature |
|---|---|---|---|
| Newsroom | Cable-news crawl | Archivo Narrow | Navy band, tags in each site's own color |
| Trading Floor | Exchange LED board | VT323 | Amber diodes, dot-gap overlay, red/green tags like up/down |
| Teletext | Ceefax page | VT323 | Seven broadcast colors at full strength, blue time panel |
| Departures | Split-flap board | Archivo Narrow caps | Hinge line across each flap, station-clock yellow |
| Broadsheet | Newsprint | Newsreader | Grey-cream paper, rules between stories |
| Phosphor | Green-screen terminal | IBM Plex Mono | Scanlines, slight glow, inverse-video tags |
| Interstate | Highway guide sign | Overpass | Sign green with a white inset border, shield-blue and warning-yellow tags |
| Yotsuba | 4chan's original style | Arial | Cream page, red subject lines, green names |
| Old Reddit | old.reddit.com | Verdana | Link-blue titles, pale blue header |
| Darkroom | Night use | Archivo Narrow | Only deep reds on black |

## Form factors

- **Band**: full width, 32 px, docked at the top or bottom. Crawls, or rolls one headline at a time.
- **Mini bar**: 640×32, floating. Same scroll modes as the band.
- **Sidebar**: 360 px wide, full height, docked left or right. Rolls continuously; headlines wrap.
- **Widget**: 420×280, floating. Same layout as the sidebar.

Floating windows move by dragging the time panel. Tall windows never crawl, because a sideways crawl in a narrow box shows only a few words at a time.

## Shape and motion

- Spacing base 4 px. Radius comes from the theme: 0 for screens and print, 2 px for chips, 4 px for the road sign.
- No drop shadows. Glow appears only on the two light-emitting themes (LED, phosphor).
- Trending topics are bare phrases, so each carries a context line in the muted color: a related headline for Google, a description for Bluesky.
- Motion is constant speed only. Hover pauses, and the wheel scrubs forward. A one-row roll holds each headline 1.6–6 s, depending on speed.

## Hover panel

- 520×440, over the headline above a one-row ticker (below one docked at the top), and level with it beside a sidebar or widget, 4 px from the ticker's edge.
- It wears the current theme: band color, face, glow, surface texture, chip colors and rules (`src/renderer/panel.css`). Departures leaves out its hinge line, which belongs to a flap.
- The headline keeps the theme's case at 1.3× its headline size. Article text is sentence case at the theme's headline size in regular weight, because a page of capitals is hard to read.
- Section labels, bylines and the status line use the meta style. Comments, replies and posts are divided by the theme's rule, like stories on a tall ticker.
- Open in browser, the panel's one control, takes the time panel's colors.
- Resting on a headline fills a 2 px line in the headline color under it over the 0.35 s dwell; it stays full while that headline's panel is open. It replaced the hover underline.
- A post's or article's picture sits between the headline and the text in a 200 px box, reserved before the picture loads so the text never moves. The picture fits inside whole, from the top left, so tall screenshots aren't cropped. YouTube thumbnails are the exception: the feed's are 4:3 with black bars around the video, so they are cropped to 16:9.
- Darkroom keeps photos to its reds: brightness is mapped onto its text red, so a white sky is no brighter than a headline.
