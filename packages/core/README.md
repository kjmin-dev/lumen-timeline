# @lumen-timeline/core

The headless editing engine of [Lumen Timeline](https://lumen-timeline.studiocyf.app): commands with undo and redo, exact integer time, candidate takes, markers, plugins and versioned project JSON. It has no dependencies and runs in Node and in browsers.

```sh
npm install @lumen-timeline/core
```

```js
import { commands, createEditor, unitsToTicks } from "@lumen-timeline/core";

const sec = (n) => unitsToTicks(n, 1);
const editor = createEditor({
  project: {
    schemaVersion: 3,
    tracks: [{ id: "voice", name: "Voice" }],
    clips: [
      {
        id: "line-1",
        trackId: "voice",
        kind: "audio",
        start: sec(2),
        duration: sec(4),
        contentIn: 0,
        source: { assetId: "voice-a", streamId: "mono" },
      },
    ],
  },
});

editor.dispatch(commands.splitClip({ clipId: "line-1", at: sec(4) }));
editor.history.undo();
```

- [Guide](https://lumen-timeline.studiocyf.app/guides/editing/)
- [Getting started](https://lumen-timeline.studiocyf.app/getting-started/)
- [Source and issues](https://github.com/kjmin-dev/lumen-timeline)

The Lumen Timeline packages are released together: install the same version of each. Before 1.0, a minor version can change the API.

MIT licensed.
