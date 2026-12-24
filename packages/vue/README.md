# @lumen-timeline/vue

Vue 3 bindings for [Lumen Timeline](https://lumen-timeline.studiocyf.app): the shared timeline view as a component, and composables that select editor and transport fields.

```sh
npm install @lumen-timeline/core @lumen-timeline/timeline @lumen-timeline/vue
```

```vue
<script setup>
import { Timeline } from "@lumen-timeline/vue";
import "@lumen-timeline/timeline/style.css";
</script>

<template>
  <Timeline :editor="editor" :transport="transport" />
</template>
```

- [Guide](https://lumen-timeline.studiocyf.app/frameworks/vue/)
- [Getting started](https://lumen-timeline.studiocyf.app/getting-started/)
- [Source and issues](https://github.com/kjmin-dev/lumen-timeline)

The Lumen Timeline packages are released together: install the same version of each. Before 1.0, a minor version can change the API.

MIT licensed.
