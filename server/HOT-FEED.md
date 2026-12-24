# Hot Feed

The dashboard tab at `/hot-feed` uses the `hot-feed` permission for posts, student suggestions, assignments, reviews and live updates. All recognized dashboard roles except `RESEARCH_TEAM` have this permission. It reads its own MongoDB collection. Assignments, closed posts, previous assignments, reviews and team notes stay on the post. They do not change job counts or the Performance leaderboard.

## Filter LinkedIn posts

Hot Feed uses the dashboard's Filtered, Non-filtered and All switch. The server stores derived course, location, experience, salary and exclusion fields on each post. Editing a position updates its classification immediately. Increment the revision in `src/hotFeed.js` when changing these classification rules. On startup the server indexes existing posts in batches without changing edit versions or activity timestamps. Run `node server/scripts/index-hot-feed.js` from the repository root to prepare these fields before deployment.

Filtered allows missing or unconfirmed pay. It excludes offers with a stated minimum or cap below ₹6 LPA and internship-related posts, including mixed hiring announcements. The filter annualizes explicit monthly rupee amounts. For Data Science, the stated experience must fall entirely within 1–3.5 years inclusive. Missing experience and open-ended requirements such as `2+ years` go to Non-filtered.

Choose All and then Salary unconfirmed to see non-internship posts without a confirmed salary floor, including those that miss other Filtered requirements.

Filtered also requires a supported course, an Indian location and the usual employer and minimum experience checks. Courses other than Data Science still allow unstated experience. LinkedIn feed searches are worldwide, so "Remote" alone cannot confirm an Indian location. The importer accepts an explicit boolean `fromExtraSearch` for posts found only by an extra search. Non-filtered contains every post that misses any check. All combines both views. Staff can still edit posts, assign contacts and record feedback in either view.

Use the checkboxes to copy selected posts in feed order. Each numbered entry includes available phones, emails, company and HR name. When no HR name is given, the feed uses the individual post author. A company page supplies a company name only. Changing filters clears the selection.

For multiple roles in one post, separate the titles with ` · `. Each matching course includes the post. All courses counts it once. The shared feed stays in publication order, and the CSV includes all matches for the current view and filters.

## Add LinkedIn posts

Preview the daily search queries without spending credits with `node server/scripts/collect-hot-feed.js --plan`. To start paid Apify searches, run `node server/scripts/collect-hot-feed.js --run li-YYYYMMDD-HHMM` with a fresh run name. Reuse that name only to resume an interrupted run. The same role searches supply both views. The collector validates posts and the 24-hour window before writing numbered JSON arrays to `data/tmp/<run-name>`. Each `.meta` file includes rejection counts. Review the retained candidates and remove reposts before importing the selected JSON arrays.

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

The server and dashboard share a paginated API. A feed request returns the first 50 matches in descending publication time and ID order. Scrolling requests the next 50 using the returned cursor. Counts cover the full matching set. CSV downloads fetch every matching page in batches of 500 without the unused post body. The authenticated `POST /api/hot-feed/refresh` endpoint accepts the versions already displayed and returns the current order and changed posts. It makes no edits.

Install backend dependencies from the root lockfile and deploy the server and client together. Use the normal server entry point. Allow WebSocket upgrades at `/api/hot-feed/live` on the API host. WebSocket selection indicators are shared within a server process. Multiple replicas need a shared presence broker for cross-replica indicators. Live rows use MongoDB timestamps to detect external imports. If WebSockets disconnect, browsers retry and load changes using HTTP every 15 seconds.

## Review Hot Feed assignments

Admins can open the Hot Feed summary on the Review board or go directly to `/review?report=hot-feed`. Both show combined totals alongside Filtered and Non-filtered counts, independent of the dashboard switch. Dates use the time the assignment was made in IST. A post published earlier can have an assignment in the selected period.

Active assignments exclude removals. Feedback and CV counts use each active assignment's latest remark, including updates made after the selected dates. Click a count to see its assignments, earlier remarks and LinkedIn links. The full CSV includes removals. Export results uses the current detail filters and includes rows beyond the first page.

## Connect Apollo

Deploy the manual lookup backend before enabling Apollo. Stop any old workers first, since older versions automatically process the backlog. Set `APOLLO_API_KEY` with People Enrichment access and `APOLLO_PUBLIC_ORIGIN` on the server only. Use the public HTTPS origin of this backend, for example `https://api.example.org`, without a path. Restart the server. Allow HTTPS POST to `/api/hot-feed/apollo/<token>` and exclude the callback path from request logs because it includes a one-time secret. [Apollo phone lookup documentation](https://docs.apollo.io/docs/retrieve-mobile-phone-numbers-for-contacts).

In **Hot Feed → Email only**, click **Add contact from Apollo** under the relevant address. Check the original post first if the mailbox owner is unclear. A click sends only the selected email for enrichment and may use Apollo credits. Staff can also do this from the assignment panel. Loading a post, importing it or confirming its title never starts a lookup.

For automatic status checks, give the same key access to [Poll Webhook Result](https://docs.apollo.io/reference/poll-webhook-result) (`api/v1/webhook_result/show`). The server checks pending requests using Apollo’s top-level `request_id_str`. Checks begin after about 10 seconds and slow down for longer waits. When the key lacks permission or the original request has no usable ID, the server still accepts the callback. Checks never start another enrichment.

Results are shared across posts with the same email. Verified mobile and direct numbers appear automatically with the source email and can be assigned like other contacts. The Hottest badge is reserved for numbers in the original post. Missing and skipped results are cached. A delay message appears after 30 seconds. Failed requests and lookups that time out after an hour can be retried manually. A retry may consume additional credits.

On failure, check the message below the retry button. The backend stores a short failure category and the HTTP status when available. It discards raw error messages because they can contain contact details or the callback token. Older failures may have no recorded reason. For those, check the Apollo account's API activity at the original request time before retrying.

If the initial response is lost, a verified callback can still complete the lookup until the one-hour expiry or a manual retry. If Apollo explicitly rejects the callback URL, the next manual retry uses [poll-only enrichment](https://docs.apollo.io/reference/people-enrichment). This needs Poll Webhook Result access. Correct the public backend origin for future lookups.
