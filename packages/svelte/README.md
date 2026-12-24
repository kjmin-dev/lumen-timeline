# @lumen-timeline/svelte

Svelte 5 bindings for [Lumen Timeline](https://lumen-timeline.studiocyf.app): the shared timeline view as an attachment, and selectors for editor and transport fields.

```sh
npm install @lumen-timeline/core @lumen-timeline/timeline @lumen-timeline/svelte
```

```svelte
<script>
  import { timeline } from "@lumen-timeline/svelte";
  import "@lumen-timeline/timeline/style.css";
</script>

<div {@attach timeline(() => ({ editor, transport }))}></div>
```

- [Guide](https://lumen-timeline.studiocyf.app/frameworks/svelte/)
- [Getting started](https://lumen-timeline.studiocyf.app/getting-started/)
- [Source and issues](https://github.com/kjmin-dev/lumen-timeline)

The Lumen Timeline packages are released together: install the same version of each. Before 1.0, a minor version can change the API.

MIT licensed.
