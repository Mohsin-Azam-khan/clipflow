# Clipflow

Turns long videos into short vertical clips for paid clipping campaigns and posts them to
TikTok, Instagram Reels and YouTube Shorts (Facebook Reels optional) through Buffer.
Built to run on free tiers.

## Parts
| Part | Where it runs | What it does |
|---|---|---|
| `supabase/functions/clipflow` | Supabase edge function | The connector (MCP), the worker API and the review API. Holds no secrets of its own. |
| `supabase/schema.sql` | Supabase Postgres | Campaigns, sources, clips, posts, settings |
| `worker/` | GitHub Actions, hourly | Downloads, transcribes, renders clips, uploads them, posts due clips through Buffer |
| `review/index.html` | Any static host | Phone page with Approve and Reject buttons |

## Flow
1. `add_campaign` and `add_source` through the connector.
2. The hourly worker downloads the video and reads its captions (or transcribes it).
3. Moments are picked by Claude: with `ANTHROPIC_API_KEY` in the worker, or for free through the
   connector tools `sources_needing_picks` and `submit_picks`.
4. Clips render 9:16 with the hook on the first frame and synced captions, then upload to storage.
5. Trial week: clips wait in review. After 7 days new clips are approved automatically.
6. At each daily slot the best approved clip goes to every connected Buffer channel.
7. Files of posted clips are deleted after 3 days to stay inside free storage.

## Setup
1. Supabase: run `schema.sql`, create a public storage bucket named `clips`, deploy the function
   with JWT verification off, and add a `connector_secret` row to `settings`.
2. Set `CLIPFLOW_URL` in `.github/workflows/clipflow.yml` to `https://<project-ref>.supabase.co/functions/v1/clipflow`
3. The worker signs in with its GitHub Actions identity token (the function only accepts the
   repository named in `WORKER_REPO`), so it needs no secret. Repo secrets: `BUFFER_API_KEY` for
   posting, and optionally `ANTHROPIC_API_KEY`.
4. Connector URL for Claude: `CLIPFLOW_URL/mcp/<secret>`
5. Review page: host `review/index.html` with `__CLIPFLOW_URL__` replaced, open it as `page/#<secret>`.

## Tests
    npm install
    node --experimental-strip-types tests/core.test.mjs
    python tests/test_worker.py      # needs ffmpeg and a test video at /tmp/t/src.mp4

## Not automated
Campaign marketplaces want each posted link submitted on their site. `post_log` lists what went out.
