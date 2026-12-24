# @lumen-timeline/media

Playback for [Lumen Timeline](https://lumen-timeline.studiocyf.app): video and audio-only transports over one Web Audio scheduler, readers for hours-long media, and waveform tiles built in a worker.

```sh
npm install @lumen-timeline/core @lumen-timeline/media
```

```js
import { createAudioTransport } from "@lumen-timeline/media";

// `catalog` describes your decoded streams, and `resolveBuffer` returns their AudioBuffers.
const transport = createAudioTransport({ editor, context, catalog, resolveBuffer });
await transport.play();
```

Pitch-preserving time stretch, in `@lumen-timeline/media/signalsmith`, also needs `npm install signalsmith-stretch`.

- [Guide](https://lumen-timeline.studiocyf.app/guides/transports/)
- [Getting started](https://lumen-timeline.studiocyf.app/getting-started/)
- [Source and issues](https://github.com/kjmin-dev/lumen-timeline)

The Lumen Timeline packages are released together: install the same version of each. Before 1.0, a minor version can change the API.

MIT licensed.
