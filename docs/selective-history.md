# Selective undo and redo

Map one user intention to one transaction: preview drags in session state and commit on pointer release. Write durable background results with `history: 'ignore'` so undo restores clip positions without discarding generated takes. Keep cursor motion, playback ticks, and progress animation in transient host state. Examples call `@lumen-timeline/core` directly, as in [Getting started](../apps/docs/src/content/docs/getting-started.mdx#minimal-integration).

## Public contract

```js
import { commands, createEditor } from "@lumen-timeline/core";

const editor = createEditor({ project, history: { maxEntries: 200, maxBytes: 16 * 1024 * 1024 } });
const move = commands.moveClips({ clipIds: ["line"], delta: 282240000 });
editor.dispatch(move);
editor.history.undo();

// One field update, one document revision. The user's move is still redoable.
const ignore = { history: "ignore" };
editor.dispatch(
  commands.setEntityData({
    scope: "take",
    id: "take-b",
    key: "status",
    value: "ready",
  }),
  ignore,
);

// All writes succeed together and produce a single notification.
const results = [
  commands.setEntityData({ scope: "take", id: "take-b", key: "assetId", value: "audio-42" }),
  commands.setEntityData({ scope: "asset", id: "audio-42", key: "sampleRate", value: 48000 }),
];
editor.dispatch(results, { ...ignore, expectedRevision: editor.getSnapshot().revision });
editor.history.redo();
```

| Operation                                                          | Document                    | Undo stack                         | Redo stack                         |
| ------------------------------------------------------------------ | --------------------------- | ---------------------------------- | ---------------------------------- |
| `dispatch(command)` or `dispatch(commands, { history: 'record' })` | One new revision            | Append one transaction             | Clear                              |
| `dispatch(commandOrArray, { history: 'ignore' })`                  | One new revision            | Preserve                           | Preserve                           |
| Undo                                                               | One new revision on success | Pop latest entry                   | Push the same entry                |
| Redo                                                               | One new revision on success | Push the same entry                | Pop latest entry                   |
| Rejected, empty or net-zero transaction                            | Keep the current snapshot   | Preserve                           | Preserve                           |
| `history.discard('undo' or 'redo')`, `history.clear()`             | Keep the current snapshot   | Explicitly forget selected history | Explicitly forget selected history |
| `history.forget(commit)`                                           | Keep the current snapshot   | As if `commit` had not happened    | As if `commit` had not happened    |

Policy applies to the entire call. Arrays run synchronously in order on a private draft, so later commands can reference explicit split child IDs from earlier ones. Validation checks arguments, locks, source bounds, and minimum duration during staging; exclusive-track overlaps check the final layout (allowing atomic swaps). Repeated writes to one field collapse to initial and final values. `expectedRevision` is checked before staging. Errors commit nothing and emit zero notifications.

## What history retains

- **Entry payload.** Forward/inverse clip patches by ID and before/after values for touched data fields, referencing immutable clip records and sharing nested objects. Undo/redo create new revisions; save/reopen keeps the document with empty session history.
- **Entity data.** `snapshot.entityData[scope][id][key]` stores host-defined cloned, frozen JSON (`null` is a value). Each key is the unit of conflict—put independently updated values under separate keys. `commands.removeEntityData({ scope, id, key })` deletes a field and prunes empty containers.
- **Lifetime.** Entity data is independent of clip existence: undoing a split child keeps its metadata addressable by ID, and redo restores the child with its original ID. Use stable IDs and explicitly remove metadata when retiring an entity.
- **Forgetting a commit.** A host that takes a commit back by other means (e.g., `replace` after a rejected shared edit) calls `history.forget(commit)`. A recorded transaction's entry goes unless a redo has done it again; an entry that an undo or redo moved returns to its place among the others, even if a later transaction cleared redo since. Entries that `commit` itself cleared from redo do not return. Returns whether a stack changed: `false` for ignored, evicted, discarded, or unknown commits. Only the commit object keeps a cleared entry restorable, so history holds nothing extra.
- **Retention limits.** Defaults: **200 transactions and an estimated 16 MiB across both stacks**. Recording a new edit clears redo and evicts oldest undo entries until both limits fit. One oversized newest transaction stays undoable. Zero disables recording. Inspect with `undoDepth`, `redoDepth`, and `estimatedBytes`. Byte accounting estimates logical size, caches immutable object weights, and can double-count shared values—profile the heap for actual memory.

## Replay against the current document

1. Match each recorded clip by ID. Ignored splits elsewhere don't alter IDs.
2. For retained clips, compare owned fields against expected values and restore only those fields. Touched host-data keys use value preconditions. JSON equality ignores key order and object identity.
3. Compare placement in content space so independent edits own separate values:
   - `origin` = `start − contentIn` (content zero on timeline). Owned by move.
   - `in` = `contentIn` (left content edge). Owned by left trim.
   - `out` = `contentIn + duration` (right content edge). Owned by right trim and a split's left half.

   Undoing a left trim after an unrelated move keeps the move's position; two edits to the same value conflict.

   Non-1 [rates](headless-editing.md#clip-speed) (before, after, or now) round between timeline and content space, so placement is one atomic value (`start`, `duration`, `contentIn`, `rate`): any other placement change conflicts.

   Candidate lists replay by element. Edits own takes added, removed, or moved in `takeIds`; other elements stay put. Undoing an add after another add removes only its own; already-removed takes stay gone; owned takes reinsert after their nearest surviving predecessor in the edit's list. `activeTakeId` is one value (two selections conflict). No candidates replay as empty list + no active take; emptying a list drops both fields.

   Extensions replay by namespace, or by field when a plugin declares [fields](plugins-and-persistence.md#write-a-plugin). Declared text fields merge on replay: undo removes only its typed characters and keeps concurrent edits; redo skips inserting text already at that position.

4. Undoing a split removes added clips (each must equal its recorded clip by value). Redo verifies new IDs are free and places each clip after the one it followed, or first if it was first.
5. Recheck sequence, source, and track overlap constraints on the merged result.
6. Conflicts (superseded field, missing/changed clip, exclusive overlap) return `history-conflict` with target and reason, leaving document and both stacks unchanged. Resolve and retry, discard that entry, or clear history when replacing a project. Text merges only in declared text fields; [shared sessions](sync.md#text-typed-by-several-people) order concurrent edits.

Undo/redo commits emit applied records as one `replay` command. `commands.replay(records)` runs the same rules in any editor or saved log. See [Replay commands](headless-editing.md#generated-ids-and-replay).

Design parallels: [Yjs UndoManager](https://docs.yjs.dev/api/undo-manager) · [ProseMirror history implementation](https://github.com/ProseMirror/prosemirror-history/blob/master/src/history.ts) · [Qt undo stack](https://doc.qt.io/qt-6/qundostack.html)

## Rendering and playback consequences

One batch publishes one immutable snapshot and change result; `result.history` is `record`, `ignore`, `undo`, or `redo`. Clip changes emit patches by clip ID plus old/new track intervals; host-data changes emit `dataPatches` and `inverseDataPatches` (`scope`, `id`, `key`, before/after; missing = absent).

- **Metadata-only transactions.** Preserve clip array and track indexes, emit empty geometry intervals, and skip clip scans. Document selectors still run once per revision; stable selectors skip unchanged callbacks. Status panels can subscribe directly to take fields; plugins can invalidate derived plans via data patch keys.
- **Placement edits.** Reuse the ID index when array positions hold; constructing a new flat clip array scales with clip count.
- **History subscription.** `editor.history.subscribe(listener)` reports undo depth, redo depth, and estimated bytes after stack changes (including discard/clear/forget). Ignored writes don't trigger it. Both channels support unsubscribe and emit ordered notifications under reentrant edits.

The regression suite covers grouped swaps/splits, undo after index shifts, same-field and exclusive-track conflicts, pending redo during background updates, limit eviction, and a 1,000-field metadata transaction. The offline browser fixture moves a separate audio source in an ignored batch and checks every rendered sample and retained take status across redo and undo. See [Headless editing checks](headless-editing.md#regression-checks).
