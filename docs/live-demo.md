# Running the live demo

The site's [live page](../apps/docs/src/content/docs/live.mdx) broadcasts only while viewers watch. Run locally with `npm run live`, or test the full stack with `npm run verify:live-demo`.

[A timeline on a live broadcast](live-timeline.md) · [Plan](plans/live-timeline.md)

> **Not hosted yet.** Tested locally against a local relay, S3 server, and R2. Not yet run on Cloudflare (requires account credentials).

| Part        | Host                        | Source                                          |
| ----------- | --------------------------- | ----------------------------------------------- |
| Relay       | Cloudflare MoQ relay or own | —                                               |
| Broadcaster | Container host              | `apps/live-demo` (includes `apps/recorder`)     |
| Recordings  | R2 or S3-compatible bucket  | —                                               |
| Live API    | Cloudflare Worker           | `apps/live-api`, `apps/live-api/wrangler.jsonc` |
| Demo page   | Documentation site          | `apps/docs/src/demos/LiveDemo.tsx`              |

**Start watching** sends `POST /api/session` to the live API and pings every 20 s while the tab is visible. The Worker forwards to the broadcaster, starting the fixture and recorder if idle. Broadcasts stop after 1 min idle or 30 min max; active viewers move to a fresh broadcast and recording.

## Put it up

1. **Relay.** Create a relay in Cloudflare under **Media > Realtime > MoQ Relay** or [via API](https://developers.cloudflare.com/moq/use-the-api/#provision-a-relay). Save both one-time tokens (default TTL: 1 year): publish+subscribe for the broadcaster, subscribe-only for viewers. Both use `https://draft-18.cloudflare.mediaoverquic.com/<token>`.
2. **Bucket.** Create R2 bucket `lumen-live-recordings` with a 1-day lifecycle delete rule and a bucket-scoped read/write API token. Nothing else deletes broadcast or clip objects.
3. **Broadcaster.** Build and run one instance (each owns its broadcast) with outbound UDP and HTTP port 8080:

   ```sh
   docker build -f apps/live-demo/Dockerfile -t lumen-live-demo .
   ```

   | Variable                                     | Value                                           |
   | -------------------------------------------- | ----------------------------------------------- |
   | `RELAY_URL`                                  | Relay URL with publish token                    |
   | `RECORDINGS`                                 | `s3://lumen-live-recordings`                    |
   | `AWS_ENDPOINT_URL`                           | `https://<account ID>.r2.cloudflarestorage.com` |
   | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | R2 API token keys                               |
   | `DEMO_TOKEN`                                 | 32+ char secret (e.g., `openssl rand -hex 32`)  |

4. **Live API.** Set your hostname in `apps/live-api/wrangler.jsonc`, build, deploy, and set secrets:

   ```sh
   npm run build
   npm ci --prefix tools/deploy --ignore-scripts
   npm run deploy:live-api
   cd apps/live-api
   ../../tools/deploy/node_modules/.bin/wrangler secret put LIVE_SIGNING_KEY
   ```

   | Secret             | Value                                                         |
   | ------------------ | ------------------------------------------------------------- |
   | `LIVE_SIGNING_KEY` | 32+ char secret for signing recording URLs                    |
   | `LIVE_RELAY_URL`   | Relay URL with **subscribe-only** token (sent to all viewers) |
   | `LIVE_DEMO_URL`    | Broadcaster URL                                               |
   | `LIVE_DEMO_TOKEN`  | Matches broadcaster `DEMO_TOKEN`                              |

5. **Site.** Set repo variable `LIVE_API` (e.g., `https://lumen-live.studiocyf.app`) and run the Docs workflow. Without it, the page shows local run instructions.

## What it costs and who can use it

- **Writes.** ~4 objects/s (~15,000 writes/h) while live (video/audio fragments, index page, peaks); zero while idle.
- **Unauthenticated start.** `POST /api/session` needs no credentials, but keeps at most one broadcast running.
- **Public clip cutting.** Requires recording access (public in the demo); clips cap at 1 min, bounded by hostname rate limiting.
- **Shared viewer token.** Cloudflare caps relays at [10 tokens](https://developers.cloudflare.com/moq/use-the-api/#create-a-connection-token), so viewers share `LIVE_RELAY_URL`. Rotate by creating a new token, updating the secret, and revoking the old one; clients switch on next connection.

## Check a relay

Run traces against an external relay (publishes under a random name; prints neither URL):

```sh
LIVE_RELAY_PUBLISH=https://… LIVE_RELAY_WATCH=https://… npm run verify:live-latency
```

Reports wire transport and publish-to-draw latency. Run `verify:live-clips` against the same relay to check the recorder and index track.
