# @lumen-timeline/react

React 19 bindings for [Lumen Timeline](https://lumen-timeline.studiocyf.app): the shared timeline view as a component, and hooks that select editor and transport fields.

```sh
npm install @lumen-timeline/core @lumen-timeline/timeline @lumen-timeline/react
```

```jsx
import { Timeline } from "@lumen-timeline/react";
import "@lumen-timeline/timeline/style.css";

export function App() {
  return <Timeline editor={editor} transport={transport} />;
}
```

- [Guide](https://lumen-timeline.studiocyf.app/frameworks/react/)
- [Getting started](https://lumen-timeline.studiocyf.app/getting-started/)
- [Source and issues](https://github.com/kjmin-dev/lumen-timeline)

The Lumen Timeline packages are released together: install the same version of each. Before 1.0, a minor version can change the API.

MIT licensed.
