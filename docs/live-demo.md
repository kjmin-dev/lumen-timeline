# Running the live demo

The documentation site's [live page](../apps/docs/src/content/docs/live.mdx) watches a broadcast that is on the air only while someone watches. This describes the parts behind it and how to put them up. On one machine, `npm run live` runs the example page over the same recorder, relay and API, and `npm run verify:live-demo` drives the site's own demo over all of it.

[A timeline on a live broadcast](live-timeline.md) · [Plan](plans/live-timeline.md)

> **Not hosted yet.** The parts are checked together on one machine, over a local relay, and the recorder and the Worker each against a local S3 server and a local R2. No part has run on Cloudflare: that needs the account's credentials.

| Part          | Where it runs                       | Source                                          |
| ------------- | ----------------------------------- | ----------------------------------------------- |
| Relay         | Cloudflare's MoQ relay, or your own | —                                               |
| Broadcaster   | Any host that runs a container      | `apps/live-demo`, with `apps/recorder` in it    |
| Recordings    | An R2 or S3-compatible bucket       | —                                               |
| Live API      | A Cloudflare Worker                 | `apps/live-api`, `apps/live-api/wrangler.jsonc` |
| The demo page | The documentation site              | `apps/docs/src/demos/LiveDemo.tsx`              |

A reader presses **Start watching**; the page asks the live API for the broadcast with `POST /api/session` and asks again every 20 seconds while its tab is in view. The Worker passes the request to the broadcaster, which publishes the fixture and starts the recorder if nothing is on the air. A minute without a request ends the broadcast, and half an hour ends it in any case; whoever still watches is given the next one, which is a broadcast and a recording of its own.

## Put it up

1. **The relay.** In the Cloudflare dashboard, create a relay under **Media > Realtime > MoQ Relay**, or [with the API](https://developers.cloudflare.com/moq/use-the-api/#provision-a-relay). It comes with two tokens, shown once: one that may publish and subscribe, for the broadcaster, and one that may only subscribe, for viewers. Tokens last a year unless given an earlier end. The relay's URL is `https://draft-18.cloudflare.mediaoverquic.com/<token>`, for both; the token names the relay.
2. **The bucket.** Create an R2 bucket named `lumen-live-recordings`, with a lifecycle rule that deletes objects after a day, and an R2 API token that may read and write that bucket alone. Every broadcast and every clip leaves objects in it, and nothing else deletes them.
3. **The broadcaster.** Build and run the image. It needs outbound UDP for the relay and serves HTTP on port 8080.

   ```sh
   docker build -f apps/live-demo/Dockerfile -t lumen-live-demo .
   ```

   | Variable                                     | Value                                                                    |
   | -------------------------------------------- | ------------------------------------------------------------------------ |
   | `RELAY_URL`                                  | The relay's URL with the token that may publish                          |
   | `RECORDINGS`                                 | `s3://lumen-live-recordings`                                             |
   | `AWS_ENDPOINT_URL`                           | `https://<account ID>.r2.cloudflarestorage.com`                          |
   | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | The R2 token's keys                                                      |
   | `DEMO_TOKEN`                                 | A secret of 32 characters or more, such as `openssl rand -hex 32` prints |

   Run one instance: each holds the broadcast it started.

4. **The live API.** Put a hostname of yours in `apps/live-api/wrangler.jsonc`, build, set the secrets and deploy.

   ```sh
   npm run build
   npm ci --prefix tools/deploy --ignore-scripts
   npm run deploy:live-api
   cd apps/live-api
   ../../tools/deploy/node_modules/.bin/wrangler secret put LIVE_SIGNING_KEY
   ```

   | Secret             | Value                                                                                      |
   | ------------------ | ------------------------------------------------------------------------------------------ |
   | `LIVE_SIGNING_KEY` | A secret of 32 characters or more; the recordings' URLs are signed with it                 |
   | `LIVE_RELAY_URL`   | The relay's URL with the token that may **only subscribe**: every viewer is given this URL |
   | `LIVE_DEMO_URL`    | The broadcaster's address                                                                  |
   | `LIVE_DEMO_TOKEN`  | The broadcaster's `DEMO_TOKEN`                                                             |

5. **The site.** Set the repository variable `LIVE_API` to the live API's address, such as `https://lumen-live.studiocyf.app`, and run the Docs workflow. A build without it shows how to run the demo locally in the demo's place.

## What it costs and who can use it

- **Writes.** While on the air, the recorder writes the video and audio fragments of each second, and the index page and peaks that cover them: about four objects a second, some 15,000 writes an hour. Off the air it writes nothing.
- **Anyone can start it.** `POST /api/session` asks for no credentials. At worst it keeps one broadcast on the air; it never starts a second beside it.
- **Anyone can cut clips.** A clip needs access to the recording, which the demo gives to everyone, and is at most a minute long. A rate limit on the hostname bounds how many are made.
- **The viewers' token.** Cloudflare advises a token per client, but a relay has [at most ten](https://developers.cloudflare.com/moq/use-the-api/#create-a-connection-token), so viewers share one. Everyone who watches receives the relay URL in `LIVE_RELAY_URL`. To change it, make another, set the secret again and revoke the old one; pages use the new one from their next connection.

## Check a relay

The traces run over a relay elsewhere when the environment names one. They publish under a random name, and print neither URL.

```sh
LIVE_RELAY_PUBLISH=https://… LIVE_RELAY_WATCH=https://… npm run verify:live-latency
```

It publishes the fixture, watches it in a browser and reports the wire transport and the delay from publication to display. `verify:live-clips` checks the recorder and the index track over the same relay.
