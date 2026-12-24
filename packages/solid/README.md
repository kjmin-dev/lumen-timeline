# @lumen-timeline/solid

SolidJS 2 bindings for [Lumen Timeline](https://lumen-timeline.studiocyf.app): the shared timeline view on an element of yours, and signals that select editor and transport fields.

```sh
npm install @lumen-timeline/core @lumen-timeline/timeline @lumen-timeline/solid
```

```jsx
import { createSignal } from "solid-js";
import { createTimeline } from "@lumen-timeline/solid";
import "@lumen-timeline/timeline/style.css";

export function App() {
  const [element, setElement] = createSignal();
  createTimeline(element, () => ({ editor, transport }));
  return <div ref={setElement} />;
}
```

- [Guide](https://lumen-timeline.studiocyf.app/frameworks/solid/)
- [Getting started](https://lumen-timeline.studiocyf.app/getting-started/)
- [Source and issues](https://github.com/kjmin-dev/lumen-timeline)

The Lumen Timeline packages are released together: install the same version of each. Before 1.0, a minor version can change the API.

MIT licensed.
