# @lumen-timeline/timeline

The timeline view of [Lumen Timeline](https://lumen-timeline.studiocyf.app): tracks, clips, waveforms, trimming, snapping and keyboard editing in the browser, drawn through WebGL2, WebGPU or Canvas 2D.

```sh
npm install @lumen-timeline/core @lumen-timeline/timeline
```

```js
import { mountTimeline } from "@lumen-timeline/timeline";
import "@lumen-timeline/timeline/style.css";

// `editor` is from @lumen-timeline/core, `transport` from @lumen-timeline/media or your own.
const view = mountTimeline(document.querySelector("#timeline"), { editor, transport });
```

- [Guide](https://lumen-timeline.studiocyf.app/guides/timeline-view/)
- [Getting started](https://lumen-timeline.studiocyf.app/getting-started/)
- [Source and issues](https://github.com/kjmin-dev/lumen-timeline)

The Lumen Timeline packages are released together: install the same version of each. Before 1.0, a minor version can change the API.

MIT licensed.
