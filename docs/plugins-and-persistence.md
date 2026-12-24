# Plugins and persistence

A project is JSON. Core owns tracks, clips, takes, and markers; app data lives in `extensions[namespace]` (validated, migrated, and split by plugins) or `entityData` (uninterpreted fields written via `setEntityData`; see [selective history](selective-history.md#what-history-retains)).

## Write a plugin

Each plugin owns one `extensions` namespace across clips, tracks, markers, and takes. Prefix with your app name (e.g., `app.subtitles`) to avoid collisions.

```js
import { commands, createEditor, definePlugin } from "@lumen-timeline/core";

// Version 1 stored { text }. Version 2 adds the speaker, unknown for older lines.
const subtitles = definePlugin({
  namespace: "app.subtitles",
  version: 2,
  // People can type into the text together; the speaker is replaced whole.
  fields: { text: { type: "text" }, speaker: { type: "value" } },
  validate({ value }) {
    if (typeof value?.text !== "string") return "A subtitle needs its text";
    if (value.speaker !== null && typeof value.speaker !== "string")
      return "A subtitle's speaker is a name or null";
  },
  migrate({ value, from }) {
    return from < 2 ? { ...value, speaker: null } : value;
  },
  onSplit({ value }) {
    // Both halves keep the speaker. The text stays with the left half until it is retimed.
    return { left: value, right: { text: "", speaker: value.speaker } };
  },
});

const editor = createEditor({ project, plugins: [subtitles] });
editor.dispatch(
  commands.updateClip({
    clipId: "line-12",
    extensions: { "app.subtitles": { text: "Over here!", speaker: "Mira" } },
  }),
);
// Typing: the range replaced in the text the author saw.
editor.dispatch(
  commands.editText({
    target: "clip",
    id: "line-12",
    namespace: "app.subtitles",
    field: "text",
    base: "Over here!",
    edits: [{ from: 10, to: 10, insert: " Quick!" }],
  }),
);
```

- **`version`.** Positive integer recorded in `extensionVersions` once opened (version `1` is omitted). Bump it when the payload shape changes.
- **`validate({ target, id, value })`.** Runs on load (after migration) and on every edit writing a payload (add/update clip, track, marker, take; both split halves). `target` is `"clip"`, `"track"`, `"marker"`, or `"take"`. Returning a nonempty string rejects with `invalid-extension`.
- **`migrate({ target, id, value, from })`.** Runs once per payload on a copy before validation when the project records an earlier version `from`. Return the new payload, or `undefined` to drop the namespace from that record. Omit `migrate` to keep earlier payloads as-is. Non-JSON return values fail with `invalid-extension`.
- **`onSplit({ clip, left, right, at, value })`.** Returns `{ left, right }` (`undefined` omits that half). Both halves are validated. Without it, clips carrying the namespace cannot split.
- **`fields`.** Optional map of `{ type: "text" }` or `{ type: "value" }` (payload must be an object). `text` fields hold a string or are absent; `commands.editText` merges concurrent range edits ([shared sessions](sync.md#text-typed-by-several-people)). Undo/redo/replay own declared fields independently (undoing `speaker` won't conflict with typing in `text`; undoing typing removes only those characters). `value` fields replace whole.
- **Registration.** Pass plugins to `createEditor({ project, plugins })` and `migrateProject(project, { plugins })`. Duplicate namespaces, non-function `validate`/`migrate`/`onSplit`, or unknown field types fail with `invalid-extension`.

## Save and reopen

`JSON.stringify(editor.getSnapshot())` serializes the project; `JSON.parse` + `createEditor` reopens it at the same revision. History stays local to the editor, and selection to the session.

```js
const text = JSON.stringify(editor.getSnapshot());
const reopened = createEditor({ project: JSON.parse(text), plugins: [subtitles] });
```

Coalesce saves while editing by writing the latest immutable snapshot once the active write completes. Your storage layer—not the editor—rejects stale writes from other sessions:

```js
let saving = null;
let dirty = false;

editor.subscribe(
  (snapshot) => snapshot.revision,
  () => void save(),
);

async function save() {
  dirty = true;
  if (saving) return saving;
  saving = (async () => {
    while (dirty) {
      dirty = false;
      const snapshot = editor.getSnapshot();
      // `store` is the host's: a file, IndexedDB or a server that rejects a stale write.
      await store.write(JSON.stringify(snapshot), { revision: snapshot.revision });
    }
  })().finally(() => (saving = null));
  return saving;
}
```

## Schema versions

`schemaVersion` is versioned independently of packages. Editors write `SCHEMA_VERSION` and migrate a copy of earlier schemas.

| Schema | Changes                                                                                                                                                      |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1      | The first schema.                                                                                                                                            |
| 2      | A clip's [`gain`](headless-editing.md#clip-gain) and the project's `extensionVersions`. A schema-1 reader would play the one at unity and ignore the other.  |
| 3      | A clip's [`open`](headless-editing.md#clips-that-follow-a-stream): its end follows its stream. A schema-2 reader would end such a clip at its stored length. |

- **Earlier schemas.** `createEditor` migrates a copy, validates it, and opens the upgraded snapshot without mutating the input. Schema 1 lacks later fields and schema 2 lacks `open`; rename colliding host fields before loading.
- **Later schemas.** Open read-only if readable under current rules: `editor.readOnly` is `"newer-schema"`, and dispatch, undo, redo, preview, and replace fail with `read-only` and that target. [Timeline views](vanilla-timeline.md) default read-only. Snapshots keep `schemaVersion` and all fields as written. Unreadable projects fail with `unsupported-schema`.

Call `migrateProject` to migrate before opening or back up originals first:

```js
import { migrateProject, SCHEMA_VERSION } from "@lumen-timeline/core";

const original = JSON.parse(await file.text());
const migration = migrateProject(original, { plugins: [subtitles] });
// { project, from, extensions: [{ namespace, from, to }], unread, readOnly, upgraded }
if (migration.upgraded) {
  await backups.write(file.name, JSON.stringify(original));
  await files.write(file.name, JSON.stringify(migration.project));
}
const editor = createEditor({ project: migration.project, plugins: [subtitles] });
```

`migrateProject` throws `EditError` before any write on failure and returns a frozen snapshot that `createEditor` opens without re-migrating.

## Missing and newer plugins

Editors preserve unreadable payloads verbatim so projects pass safely through viewers, scripts, and older builds.

- **Without the plugin.** Payloads are unvalidated. Move, trim, retime, gain, take, marker, rename, and removal edits keep them intact and save them back. Splits of clips carrying the namespace fail with `split-policy-required`. The `extensionVersions` entry stays; reopening with the plugin restores validation and splits.
- **From a later version.** When `extensionVersions` records a higher version than the registered plugin, the namespace opens unread (kept and unvalidated). Splitting fails with `split-policy-required` naming the later version. `migrateProject(project, { plugins }).unread` lists these namespaces; the recorded version is never lowered.
- **Writing.** Edits writing payloads for unregistered namespaces are unchecked—write them only when you know the shape.

## Regression checks

`packages/core/test/migrate.test.ts` tests fixtures in `packages/core/test/fixtures`: `schema-1.json` (v1 plugin on track, clips, marker, and take, plus unowned payload, entity data, and host fields) migrated with plugin v2 must match `schema-3.json` exactly; `schema-2.json` migrates by version alone; the golden file opens unchanged.

- **Previous schema.** Opens schema 1, splits, sets gain, adds a payload, saves/reopens to the same snapshot, and undoes back to the migrated project (input unchanged).
- **Missing plugin.** Preserves payloads, refuses to split clips carrying one, splits others, and revalidates/splits when reopened with the plugin.
- **Later versions.** Version-3 payloads survive a version-2 editor unread and unvalidated. Schema-4 projects open read-only, refuse all edits, and save verbatim; unreadable schema-4 projects fail with `unsupported-schema`.

Run `npm test`.
