# The live demo's broadcaster: ffmpeg draws the fixture, `moq` publishes it, the recorder records it.
# Build it from the root of the repository:
#   docker build -f apps/live-demo/Dockerfile -t lumen-live-demo .
FROM rust:1.95-slim-bookworm AS recorder
RUN apt-get update && apt-get install -y --no-install-recommends build-essential cmake pkg-config && rm -rf /var/lib/apt/lists/*
WORKDIR /recorder
COPY apps/recorder/Cargo.toml apps/recorder/Cargo.lock ./
COPY apps/recorder/src ./src
RUN cargo build --release --locked

FROM node:26-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=recorder /recorder/target/release/lumen-recorder /usr/local/bin/
COPY scripts/moq-tools.mjs scripts/
COPY examples/live/fixture.mjs examples/live/fixture-pixels.mjs examples/live/fragment-clock.mjs examples/live/
COPY apps/live-demo/demo.mjs apps/live-demo/server.mjs apps/live-demo/
# The releases are checked against the digests in the script.
RUN node scripts/moq-tools.mjs
USER node
ENV PORT=8080
EXPOSE 8080
CMD ["node", "apps/live-demo/server.mjs"]
