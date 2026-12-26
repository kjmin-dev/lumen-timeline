# Lumen Timeline

Lumen Timeline is a JavaScript framework for building browser-based audio and video editors. Its smallest integration is a timeline mounted beneath an existing player. A dubbing studio can add synchronized audio tracks, alternate takes and a bilingual script inspector. A podcast editor can use the same engine with an audio clock and a chapter list.

```sh
npm install @lumen-timeline/core @lumen-timeline/timeline @lumen-timeline/media
```

[Getting started](https://lumen-timeline.studiocyf.app/getting-started/) mounts a first timeline. The framework wrappers, `sync` and `live` are packages of their own in the same scope.

The core owns editing commands, time and history. A shared browser view handles waveforms, pointer input and playhead updates. React, Svelte, SolidJS and Vue each have a thin wrapper around that view, targeting the latest stable major of the framework.

**Project status** — Milestones 1 to 6 and every acceptance gate, including the reference-hardware gates (captured 30-minute A/V sync, repeated GPU/Canvas rendering runs, screen-reader and IME editing), are complete. Headless clip and marker commands, clip speed and gain, selective history, schema 3 migrations, incremental chunked playback, WebCodecs byte-range decoding, optional server-free sync and level-of-detail timeline rendering drive video, audio-only and external-player workspaces through WebGL2, WebGPU or Canvas 2D from one layout. React, Svelte, SolidJS and Vue wrappers mount the same view and match the vanilla consumer in one acceptance suite and benchmark. The dubbing studio, podcast editor and multitrack music examples run on the packages' public entry points. See the [roadmap](ROADMAP.md) for the exit criteria and evidence.

- [Core implementation architecture](docs/core-architecture.md) defines the TypeScript editing engine, sample scheduling and optional Rust waveform worker.
- [Design](docs/design.md) covers the project format, playback clocks, editing semantics, GPU rendering and extension API.
- [Roadmap](ROADMAP.md) lists the implementation milestones, framework version targets and acceptance tests.
- [Clock verification](docs/clock-and-wasm.md) explains how to run the headless regressions, browser playback probes and Rust 1.100 waveform benchmarks.
- [Headless clip editing](docs/headless-editing.md) shows the workspace API for transactional trim, split, move, clip speed and undo/redo.
- [Timeline reads and audio plans](docs/playback-read-api.md) covers revision-pinned placement queries, stream catalogs and source sample ranges.
- [Incremental playback](docs/incremental-playback.md) covers edit-time voice reconciliation, buffer resolution and continuous-audio regression tests.
- [Vanilla timeline example](docs/vanilla-timeline.md) runs a two-track guide with selection, zoom and playback, drawn through WebGL2, WebGPU or Canvas 2D.
- [Media transports](docs/media-transports.md) describes the video and audio-only clocks, their shared Web Audio scheduler, both runnable workflows and pitch-preserving time stretch with Signalsmith Stretch.
- [Waveform tiles](docs/waveforms.md) builds the peaks drawn in clips in a worker, with an optional Rust SIMD kernel and a byte budget.
- [Long media](docs/long-media.md) reads sessions of hours in chunks through a host-written reader, within a memory budget, loading ahead of the playhead and staying locked to the clock at every chunk edge.
- [Framework wrappers](docs/frameworks.md) mount the same view in React, Svelte, SolidJS and Vue and let their components select editor and transport fields, checked against the vanilla consumer.
- [Sharing a project between editors](docs/sync.md) covers the optional sync package: sessions, the sequencer, confirmation policies and handover, with no server required.
- [Plugins and persistence](docs/plugins-and-persistence.md) covers domain plugins, saving a project, schema migrations and what an editor does with data it cannot read.
- [Attach to an existing player](docs/external-players.md) follows a player you did not build: through its media element, or through an adapter over an embed's API.
- [A timeline on a live broadcast](docs/live-timeline.md) follows a Media over QUIC broadcast at its edge, scrubs back through a recording of it and cuts clips at keyframes while it runs.
- [Delivery plans](docs/plans/README.md) record each completed slice: its user outcome, the PRs that delivered it and their merge gates.
- [Documentation site](https://lumen-timeline.studiocyf.app) publishes the guides, package reference, benchmarks and live demos from `apps/docs`.

## Development

The core, media, timeline, sync and framework wrapper packages are written in strict TypeScript. [tsrs](https://github.com/oxc-project/tsrs) type-checks them and emits each package's `dist`, which browsers and Node load by default. `npm install` builds them. `npm run build` rebuilds them, and `npm test` runs the suite directly against the TypeScript sources on Node 26. [oxfmt](https://oxc.rs/docs/guide/usage/formatter.html) formats the repository with its default configuration. [Oxlint](https://oxc.rs/docs/guide/usage/linter.html) enforces correctness rules, package boundaries and type-aware rules that keep `any` out of the core. It also bans `as` and non-null `!` assertions, so the compiler checks every type.

Run `npm run check` before committing. It runs:

- the format check and lint;
- the build;
- the tests, against the sources, and a check that each package's built entry points import with the same exports as its sources;
- a parity check, in which the TypeScript 7.1 compiler must report the same diagnostics as tsrs and emit identical files;
- an API check that compares each package's declarations with its `api` snapshot. After an intended API change, run `npm run api:update`;
- a link check, in which every relative Markdown link and heading anchor must resolve.

Every package's tests in `packages/*/test` are type-checked TypeScript. `npm run fix` applies safe lint fixes and formatting. `npm install` also sets up a [lefthook](https://lefthook.dev) pre-commit hook that checks staged files, type-checks and runs the unit tests. CI repeats every check, and runs the browser traces in `scripts/traces.mjs` in Chromium, Firefox and WebKit. A pull request runs the jobs its changed files can affect (`scripts/ci-plan.mjs`), and in Firefox and WebKit only the traces whose behavior depends on the engine; main runs every trace in every engine, and every seed of the longer simulations (`LUMEN_FULL=1`). `node scripts/traces.mjs <suite> [--engine firefox] [--full]` runs a suite locally. To skip formatting-only commits in local blame, run `git config blame.ignoreRevsFile .git-blame-ignore-revs`.

## Releasing

The nine packages in `packages` are released together, at one version, and depend on one another at exactly that version. They are [on npm](https://www.npmjs.com/org/lumen-timeline) since 0.1.0; the recorder, the live API and the documentation site stay private.

`npm run pack:check` is the gate, and CI runs it: it packs every package, installs the tarballs in projects outside the repository, imports every entry in Node, type-checks the declarations and bundles them with Vite. To release, set the version in every package and in the dependencies between them, then run `npm ci`, `npm run check` and `npm run pack:check`, and publish the nine by name from an account that can write to the `@lumen-timeline` scope:

```sh
npm publish -w packages/core -w packages/timeline -w packages/media -w packages/sync -w packages/live -w packages/react -w packages/svelte -w packages/solid -w packages/vue
```

`npm publish --workspaces` publishes the nine too, but then fails on the documentation site, which has no version.

## License

[MIT](LICENSE)
