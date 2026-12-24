# @lumen-timeline/live

A timeline on a live broadcast, for [Lumen Timeline](https://lumen-timeline.studiocyf.app): follow the live edge, scrub back through a recording of it and cut clips at keyframes while it runs.

```sh
npm install @lumen-timeline/core @lumen-timeline/media @lumen-timeline/live
```

The Media over QUIC edge, in `@lumen-timeline/live/moq`, also needs `@moq/watch` and `@moq/net` at the versions this package names as peers. It loads through a bundler, and in TypeScript its types need `"moduleResolution": "bundler"`.

- [Guide](https://lumen-timeline.studiocyf.app/guides/live-timeline/)
- [Getting started](https://lumen-timeline.studiocyf.app/getting-started/)
- [Source and issues](https://github.com/kjmin-dev/lumen-timeline)

The Lumen Timeline packages are released together: install the same version of each. Before 1.0, a minor version can change the API.

MIT licensed.
