# Hot Feed

The dashboard tab at `/hot-feed` uses the `hot-feed` permission for posts, student suggestions, assignments, reviews and live updates. All recognized dashboard roles except `RESEARCH_TEAM` have this permission. It reads its own MongoDB collection. Assignments, closed posts, previous assignments, reviews and team notes stay on the post. They do not change job counts or the Performance leaderboard.

## Filter LinkedIn posts

Hot Feed uses the dashboard's Filtered, Non-filtered and All switch. The API derives course matches, cities, experience and the exclusion reason when it reads a post or returns an edit. Existing posts need no migration. Editing a position can change its course immediately.

Filtered posts must match a supported course, state an Indian location and pass the employer check. Hot Feed allows unstated experience. When a minimum is given, the opening rules apply. LinkedIn feed searches are worldwide, so "Remote" alone cannot confirm an Indian location. The importer accepts an explicit boolean `fromExtraSearch` for posts found only by an extra search. Non-filtered keeps excluded and unclassified posts accessible.

Use the checkboxes to copy selected posts in feed order. Each numbered entry includes available phones, emails, company and HR name. When no HR name is given, the feed uses the individual post author. A company page supplies a company name only. Changing filters clears the selection.

For multiple roles in one post, separate the titles with ` · `. Each matching course includes the post. All courses counts it once. The shared feed stays in publication order, and the CSV includes all matches for the current view and filters.

## Add LinkedIn posts

Export the LinkedIn Post Search actor's dataset as a JSON array. From the repository root, preview counts with

```sh
node server/scripts/import-hot-feed.js posts.json
```

Save one or more files with

```sh
node server/scripts/import-hot-feed.js --save posts.json more-posts.json
```

For the 24 hours ending at an exact instant, add `--end 2026-12-18T05:59:28.867Z` (replace the timestamp). Without it, all posts in the supplied files are read. The importer checks the LinkedIn activity timestamp against postedAt. It rejects malformed inputs before writing. Re-importing the same activity preserves existing data. This command does not start paid post searches.

## Run the feed

Install backend dependencies from the root lockfile and deploy the server and client together. Use the normal server entry point. Allow WebSocket upgrades at `/api/hot-feed/live` on the API host. WebSocket selection indicators are shared within a server process. Multiple replicas need a shared presence broker for cross-replica indicators. Live rows use MongoDB timestamps to detect external imports. If WebSockets disconnect, browsers retry and load changes using HTTP every 15 seconds.

## Review Hot Feed assignments

Admins can open the Hot Feed summary on the Review board or go directly to `/review?report=hot-feed`. Choose **All** for Filtered and Non-filtered posts together. Dates use the time the assignment was made in IST. A post published earlier can have an assignment in the selected period.

Active assignments exclude removals. Feedback and CV counts use each active assignment's latest remark, including updates made after the selected dates. Click a count to see its assignments, earlier remarks and LinkedIn links. The full CSV includes removals. Export results uses the current detail filters and includes rows beyond the first page.

## Connect Apollo

On the server only, set `APOLLO_API_KEY` with People Enrichment access and `APOLLO_PUBLIC_ORIGIN` to the public HTTPS API origin without /api or a trailing slash. Restarting with both values enables automatic credit-consuming lookups, including eligible existing rows. Allow HTTPS POST to `/api/hot-feed/apollo/<token>` and exclude the callback path from request logs because it includes a one-time secret. [Apollo phone lookup documentation](https://docs.apollo.io/docs/retrieve-mobile-phone-numbers-for-contacts).

Each distinct email on open, email-only hiring posts is looked up once. Confirm an uncertain post's position before lookup. Results are associated with the queried mailbox, which may belong to someone other than the post author. Only validated mobile or direct work numbers from the callback appear as Apollo contacts. An employer switchboard in the initial response does not qualify. Failed and missing lookups remain visible and are not retried automatically. No Apollo number earns a Hottest badge.
