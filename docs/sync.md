# Sharing a project between editors

`@lumen-timeline/sync` keeps two or more editors on the same project. It is optional; core never imports it and edits, undoes, plays, and saves without it. It ships a protocol, an editor-side session, and a sequencer—with no connection, storage, or server requirement. [Plan and decisions](plans/shared-sessions.md)

Run the sequencer on a server, in one page, in a worker, or in tests. This example runs it in-page, using `connection.js` to pass JSON messages asynchronously from [`host.js`](../apps/docs/src/content/docs/getting-started.mdx#minimal-integration):

```js title="connection.js"
import { createSequencer } from "@lumen-timeline/sync";
import { editor } from "./host.js";

const sequencer = createSequencer({ id: "tidal-study", project: editor.getSnapshot() });

// One link per session: the session's end, and a function that closes the link.
export function connect() {
  const listeners = { session: new Set(), sequencer: new Set() };
  const end = (from, to) => ({
    send: (message) =>
      queueMicrotask(() => {
        for (const listener of [...listeners[to]]) listener(structuredClone(message));
      }),
    onMessage(listener) {
      listeners[from].add(listener);
      return () => listeners[from].delete(listener);
    },
  });
  const close = sequencer.connect(end("sequencer", "session"));
  return { transport: end("session", "sequencer"), close };
}
```

Each editor joins via `connectSession` and becomes ready on the first snapshot. It is a normal editor: mount the view with its own media transport (`player`, distinct from the sync `transport`). Components join on mount and leave on unmount:

<!-- framework-tabs -->

**Vanilla**

```js title="main.js"
import { createAudioTransport } from "@lumen-timeline/media";
import { connectSession } from "@lumen-timeline/sync";
import { mountTimeline } from "@lumen-timeline/timeline";
import "@lumen-timeline/timeline/style.css";
import { connect } from "./connection.js";
import { catalog, context, resolveBuffer } from "./host.js";

const link = connect();
const session = connectSession({ id: "tidal-study", transport: link.transport, policy: "queue" });
const editor = await session.ready;
const player = createAudioTransport({ editor, context, catalog, resolveBuffer });

// The page holds <div id="timeline"></div>.
const view = mountTimeline(document.querySelector("#timeline"), { editor, transport: player });

// To leave: view.dispose(), player.dispose(), session.dispose(), then link.close().
```

**React**

```jsx title="SharedEditor.jsx"
import { useEffect, useState } from "react";
import { createAudioTransport } from "@lumen-timeline/media";
import { Timeline } from "@lumen-timeline/react";
import { connectSession } from "@lumen-timeline/sync";
import "@lumen-timeline/timeline/style.css";
import { connect } from "./connection.js";
import { catalog, context, resolveBuffer } from "./host.js";

export function SharedEditor() {
  const [joined, setJoined] = useState(null);
  useEffect(() => {
    const link = connect();
    const session = connectSession({
      id: "tidal-study",
      transport: link.transport,
      policy: "queue",
    });
    let player = null;
    // `ready` rejects when the session is disposed first.
    session.ready.then(
      (editor) => {
        player = createAudioTransport({ editor, context, catalog, resolveBuffer });
        setJoined({ editor, player });
      },
      () => {},
    );
    return () => {
      player?.dispose();
      session.dispose();
      link.close();
    };
  }, []);
  if (!joined) return <p>Joining…</p>;
  return <Timeline editor={joined.editor} transport={joined.player} />;
}
```

**Svelte**

```svelte title="SharedEditor.svelte"
<script>
  import { createAudioTransport } from "@lumen-timeline/media";
  import { timeline } from "@lumen-timeline/svelte";
  import { connectSession } from "@lumen-timeline/sync";
  import "@lumen-timeline/timeline/style.css";
  import { connect } from "./connection.js";
  import { catalog, context, resolveBuffer } from "./host.js";

  let joined = $state.raw(null);
  $effect(() => {
    const link = connect();
    const session = connectSession({ id: "tidal-study", transport: link.transport, policy: "queue" });
    let player = null;
    // `ready` rejects when the session is disposed first.
    session.ready.then(
      (editor) => {
        player = createAudioTransport({ editor, context, catalog, resolveBuffer });
        joined = { editor, player };
      },
      () => {},
    );
    return () => {
      player?.dispose();
      session.dispose();
      link.close();
    };
  });
</script>

{#if joined}
  <div {@attach timeline(() => ({ editor: joined.editor, transport: joined.player }))}></div>
{:else}
  <p>Joining…</p>
{/if}
```

**SolidJS**

```jsx title="SharedEditor.jsx"
import { createSignal, onCleanup, Show } from "solid-js";
import { createAudioTransport } from "@lumen-timeline/media";
import { createTimeline } from "@lumen-timeline/solid";
import { connectSession } from "@lumen-timeline/sync";
import "@lumen-timeline/timeline/style.css";
import { connect } from "./connection.js";
import { catalog, context, resolveBuffer } from "./host.js";

export function SharedEditor() {
  const [joined, setJoined] = createSignal();
  const [element, setElement] = createSignal();
  const link = connect();
  const session = connectSession({ id: "tidal-study", transport: link.transport, policy: "queue" });
  let player = null;
  // `ready` rejects when the session is disposed first.
  session.ready.then(
    (editor) => {
      player = createAudioTransport({ editor, context, catalog, resolveBuffer });
      setJoined({ editor, player });
    },
    () => {},
  );
  onCleanup(() => {
    player?.dispose();
    session.dispose();
    link.close();
  });
  createTimeline(element, () => ({ editor: joined()?.editor, transport: joined()?.player }));
  return (
    <Show when={joined()} fallback={<p>Joining…</p>}>
      <div ref={setElement} />
    </Show>
  );
}
```

**Vue**

```vue title="SharedEditor.vue"
<script setup>
import { onUnmounted, shallowRef } from "vue";
import { createAudioTransport } from "@lumen-timeline/media";
import { connectSession } from "@lumen-timeline/sync";
import { Timeline } from "@lumen-timeline/vue";
import "@lumen-timeline/timeline/style.css";
import { connect } from "./connection.js";
import { catalog, context, resolveBuffer } from "./host.js";

const joined = shallowRef(null);
const link = connect();
const session = connectSession({ id: "tidal-study", transport: link.transport, policy: "queue" });
let player = null;
// `ready` rejects when the session is disposed first.
session.ready.then(
  (editor) => {
    player = createAudioTransport({ editor, context, catalog, resolveBuffer });
    joined.value = { editor, player };
  },
  () => {},
);
onUnmounted(() => {
  player?.dispose();
  session.dispose();
  link.close();
});
</script>

<template>
  <Timeline v-if="joined" :editor="joined.editor" :transport="joined.player" />
  <p v-else>Joining…</p>
</template>
```

<!-- /framework-tabs -->

Two instances on one page edit the same project through separate sessions.

A transport is `{ send(message), onMessage(listener) }`, one per connection, over any JSON channel (`BroadcastChannel`, WebSocket, WebRTC data channel). `createLink()` creates an in-memory pair for tests with optional loss, duplication, and reordering.

## How edits travel

Each editor applies its own edits immediately and sends the commands. The sequencer (a headless editor) applies transactions in arrival order, rejects invalid ones, and broadcasts the rest as consecutive revisions.

- **Two documents.** A session keeps the confirmed document (updated only by sequencer messages) and the visible editor (confirmed plus pending transactions). On another participant's entry, it calls `editor.replace` with the confirmed document and replays pending transactions on top. Each replay replaces its own [history entry](headless-editing.md#replace-the-document), so undo reverses the replayed edit.
- **Shared records.** The session parses the sequencer's snapshot once. The visible editor shares untouched records directly from the confirmed document, so remote entries cost only their diff.
- **Views.** Subscribers see the replacement as one commit, then one commit per replayed pending transaction, with normal `changedIds` and `affected`. Views and transports need no changes.
- **Own entries.** When the sequencer accepts a session's transaction with nothing pending ahead of it, nothing is replayed.
- **Undo and redo** travel as [`replay` commands](headless-editing.md#generated-ids-and-replay), ordered by the sequencer like any transaction.
- **History after a rejection.** An edit that was rejected, dropped, or rolled back leaves the author's history, and a rejected undo or redo can be made again, wherever newer edits stand ([`history.forget`](selective-history.md#what-history-retains)). A rejection known only through a `snapshot` keeps its entry, whose undo then conflicts.
- **Rejections.** Invalid transactions are rejected, reported, and rolled back from the author's visible document. A pending transaction that fails to replay locally stays out until the sequencer answers it; unsent ones are dropped and reported.

## Text typed by several people

Declared plugin text fields and core text fields (`clip` `name`, `track` `name`, `marker` `label`) merge concurrent edits; other fields are last-write-wins. Pass the same `plugins` to the sequencer and every session so payloads validate and undo/redo merges match:

```js
import { commands, definePlugin, diffText } from "@lumen-timeline/core";

const script = definePlugin({
  namespace: "app.script",
  version: 1,
  fields: { text: { type: "text" }, speaker: { type: "value" } },
});
const sequencer = createSequencer({ id, project, plugins: [script] });
const session = connectSession({ id, transport, plugins: [script] });

// In the field's input handler: the range the user replaced in the text the field showed,
// ending at the caret.
editor.dispatch(
  commands.editText({
    target: "clip",
    id: "line-12",
    namespace: "app.script",
    field: "text",
    base: shown,
    edits: diffText(shown, input.value, input.selectionEnd),
  }),
);

// Core text fields omit `namespace` (`clip` `name`, `track` `name`, `marker` `label`).
editor.dispatch(
  commands.editText({
    target: "marker",
    id: "chapter-1",
    field: "label",
    base: shownLabel,
    edits: diffText(shownLabel, labelInput.value, labelInput.selectionEnd),
  }),
);
```

- **Edits by range.** `editText` sends the base text and replaced ranges in UTF-16 code units. Concurrent edits transform past intervening changes: all insertions stay, and later insertions at the same point go first. Commits store the applied edits for exact replay.
- **Undo.** Undo removes only the author's typing while keeping surrounding concurrent edits. Undo tracks changed plugin namespaces (and individual declared fields within them), so undoing text does not conflict with changing another field like `speaker`. Core text fields (`clip.name`, `track.name`, `marker.label`) merge the same way.
- **Characters stay whole.** Diffs align to grapheme clusters, preserving Hangul jamo syllables, combining accents, emoji sequences, and surrogate pairs.
- **The field on screen.** Track the displayed text. On input, pass the caret as `diffText`'s third argument: in `"!!!"`, inserting after the first or last `"!"` gives the same string, so only the caret distinguishes them and keeps concurrent typing aligned. Subscribe to `session.subscribe` for `{ type: "text", changes }` reports: each carries transformed `edits` from `before` to `after` (already shifted past pending typing), so `mapTextPosition(position, change.edits)` keeps the caret on the right side even for identical concurrent insertions. For local changes (undo) or post-IME composition sync, fall back to `mapTextPosition(position, diffText(shown, text))` once the session finishes processing (e.g., in a microtask after the last commit). Wait until an IME finishes composing.
- **Limits.** When `base` diverges from the document, string diffing may place a concurrent change at a repeated substring. Editors still converge without losing or duplicating keystrokes. Diff cost scales with text and change length, so declare lines and paragraphs as text, not whole documents. [Plan and measurements](plans/text-merge.md)

## Confirmation policy

| Policy      | Connected                                                                     | Disconnected                                                                                 |
| ----------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `queue`     | Apply immediately; confirm later.                                             | Keep editing; send after reconnect.                                                          |
| `online`    | Same as `queue`.                                                              | Read-only. Unconfirmed edits roll back as one commit at `deadline`.                          |
| `confirmed` | [Hold](headless-editing.md#dispatch-gate) until accepted, then enter history. | Read-only. Held edits are discarded; unanswered held edits are also discarded at `deadline`. |

Dispatches, undos, and redos refused while read-only fail with code `read-only` and target `offline`. Under `confirmed`, undo and redo also fail with target `held` while an edit, undo, or redo is held: a held edit is not in history yet, so the newest entry would be the wrong one. The same applies after a rollback or discard until the session rejoins and learns whether the edit had been applied; if it had, it stays in the author's history. Notify the session via `session.disconnect()` and `session.reconnect(transport)`.

## Delivery

- **Exactly once, in order.** Sessions number transactions; the sequencer applies `n` only after `n − 1`. Resends are re-answered, never re-applied (so non-idempotent edits like delta moves are safe).
- **Lost messages.** Sessions send `hello` on overdue answers (`retry`, default 1 s), revision gaps (at most once per `retry`), and idle checks (`poll`, default 5 s). Early entries buffer until gaps fill. The sequencer answers with missing entries plus `joined`, or a `snapshot` if entries expired. An early `joined` reconnects immediately and settles transactions as entries arrive. Abandoned transaction numbers count as processed so they cannot apply later.
- **Actors.** The sequencer issues `session.actor` on the first `hello` to prevent ID collisions.

## Reviewing transactions

`createSequencer({ review })` intercepts transactions before application. Return `{ reject: reason }` to refuse (e.g., track permissions) or `{ commands }` to substitute commands (e.g., a filled-in generated take). Every session—including the author—replays the applied commands.

## Handing over the sequencer

`session.state()` and `sequencer.state()` return `{ project, actors, log }`: confirmed document, last processed number per actor, and retained entries. On handover, start the next sequencer from the session with the highest `session.revision` and reconnect:

```js
const next = createSequencer({ id, project: best.state() });
```

Sessions resend pending transactions; the actor table prevents double application.

A sequencer may also start from older stored state, or while the most advanced session is away. Each `accepted` entry carries a random `id` and the `after` ID of the entry before it; `joined`, `snapshot`, and `state()` name the newest as `last`. A session holding a different entry at the same revision requests a snapshot and starts over from it:

- **Unconfirmed edits stay.** They replay on the new document and are sent again. One that no longer fits is rejected or dropped, and reported.
- **Confirmed edits the stored state lacks are gone.** They leave every document and are not sent again.
- **Older versions.** The names are optional. If either side omits them, only revision numbers are compared, as before, so a restored sequencer needs every session and itself on a version that names entries.

## Reports

`session.subscribe(listener)` emits `status`, `pending` count, `text` (moved `TextEdit` lists for caret mapping), `rejected` (code and reason), `dropped` (never sent), `settled` (accepted while disconnected), `rolled-back`, `discarded`, peer `presence`, and `refused` (mismatched project `hello`). `session.presence(state)` broadcasts unordered, unstored host state (e.g., selection, playhead); last value wins.

`session.dispose()` stops syncing and leaves the visible editor usable locally.

## Example: tabs of one browser

Run `npm run example:vanilla` and open `/examples/sync/index.html` in multiple tabs. The tab holding the Web Lock runs the sequencer in-tab and orders edits over `BroadcastChannel`.

- **Handover.** When the leader closes, the new lock holder collects peers' confirmed state, starts the next sequencer from the highest revision, and announces itself so others rejoin.
- **Policies.** Append `?policy=online` or `?policy=confirmed` and `&deadline=<ms>`. **Go offline** simulates a disconnect in a follower tab.
- **Script.** **Line** edits the selected clip's `app.script` text field; type in two tabs at once to test merging.
- **Status.** Shows role, actor, connection, pending count, confirmed revision, peer selections, and the report log.

`npm run verify:shared` drives four Playwright tabs with no backend (also run in CI; pass `firefox` or `webkit` to `node examples/sync/verify.mjs`). It verifies: concurrent edit convergence; conflicting move rejection and rollback; offline `queue` catch-up; `online` read-only enforcement and deadline rollback; `confirmed` holding until acceptance; concurrent keyboard text edits (both ends, same point, offline Hangul vs. emoji) with intact carets and isolated undo; and leader-close handover.

## Checks

`npm test` verifies:

- **Convergence.** Under each policy, three sessions edit, undo, and redo randomly over lossy, duplicating, reordering links. Every editor ends equal to the sequencer, every transaction is answered and applied once in actor order, and every document opens.
- **Rewriting.** The same holds when the sequencer rewrites commands.
- **Shared records.** A session's two documents share every clip except the one its pending edit changed.
- **Policies.** Offline `queue` edits send later. `online` enforces read-only, rolls back at `deadline`, and keeps edits on early reconnect. `confirmed` holds edits until acceptance and discards them on disconnect or timeout.
- **Handover.** A successor sequencer keeps every entry any session saw and applies nothing twice. Under each policy, three sessions also converge through handovers with messages in flight, sequencers restored from older state, and subscribers that edit in response to commits and reports.
- **Undo.** Three sessions that only add their own clips and markers, with edits, undos, and redos rejected at random, dropped, and rolled back, can each undo everything left of their own without a conflict.
- **Text.** Under each policy, three typists enter CJK, Hangul syllables, and astral emoji with backspaces, caret moves, undo, redo, drops, and rejoins over lossy links. Every editor ends equal to the sequencer with well-formed text and no duplicate keystrokes. Insert-only runs retain exactly the base plus accepted keystrokes; without disconnects, per-typist order holds. Concurrent undo removes only that typist's typing, and concurrent words at one point stay whole.
- **Independence.** Core neither depends on nor imports `@lumen-timeline/sync`.
