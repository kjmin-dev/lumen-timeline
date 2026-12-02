# Sharing a project between editors

`@lumen-timeline/sync` lets two or more editors work on one project and end on the same document. It is optional: the core edits, undoes, plays and saves without it, and the core never imports it. The package ships a protocol, an editor-side session and a sequencer. It opens no connection and stores nothing, and nothing in it requires a server. [Plan and decisions](plans/shared-sessions.md)

The sequencer orders edits wherever the host chooses: a server, one page, a worker or a test. Here it runs in the same page, and `connection.js` links each session to it with JSON messages delivered asynchronously, as a socket would. It starts from the document of [`host.js`](../apps/docs/src/content/docs/getting-started.mdx#minimal-integration):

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

Each editor joins with `connectSession`. Its editor is ready once the first snapshot arrives, and it is an ordinary editor: the view mounts on it with a media transport of its own, here called `player` so as not to confuse it with the sync link. A component joins when it mounts and leaves when it goes. Each tab is a whole file:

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

Two of these components on one page edit the same project, each through its own session.

A transport is `{ send(message), onMessage(listener) }`, one per connection, and the host carries the JSON messages: over `BroadcastChannel`, a WebSocket, a WebRTC data channel or anything else. `createLink()` makes an in-memory pair for tests, with optional loss, duplication and reordering.

## How edits travel

Each editor applies its own edits at once and sends their commands. The sequencer is a headless editor of its own. It applies transactions in the order they arrive, rejects what no longer fits and announces the rest as consecutive revisions. Every session replays that order.

- **Two documents.** A session keeps the confirmed document, which only the sequencer's messages change, and the visible editor, which also shows the session's pending transactions. When another participant's entry arrives, the session replaces the visible document with the confirmed one, using `editor.replace`, and replays what is pending on top. Each replay takes over its own [history entry](headless-editing.md#replace-the-document), so undo reverses what the edit did after the replay.
- **Shared records.** The session parses the sequencer's snapshot once. The visible editor opens the confirmed editor's snapshot, and each replacement takes the confirmed records as they are, so the two documents share every record that no pending transaction changed. Another participant's entry costs its own difference, not the size of the project.
- **Views.** Subscribers of the visible editor see the replacement as one commit, then one commit per pending transaction replayed on top of it, with the usual `changedIds` and `affected`. The timeline view and the transports need no change.
- **Own entries.** When the sequencer accepts exactly what a session sent, with nothing pending ahead of it, the visible document already shows it and nothing is replayed.
- **Undo and redo** travel as [`replay` commands](headless-editing.md#generated-ids-and-replay). Like any transaction they are decided by the sequencer.
- **Rejections.** A transaction that no longer fits is rejected and reported, and the author's visible document rolls it out. A pending transaction that does not apply locally after another participant's entry is left out of the visible document until the sequencer answers it. One that was never sent is dropped and reported.

## Text typed by several people

A plugin field declared as text—or a built-in core text field (`clip` `name`, `track` `name`, `marker` `label`)—merges what two people type into it at once, where any other field keeps one person's value. Pass the same `plugins` to the sequencer and to every session, so the sequencer validates payloads and merges text in the undos and redos it orders:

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

- **Edits by range.** `editText` carries the text the author saw and the ranges they replaced, in UTF-16 code units. When the field changed in the meantime, the edits are moved past the change: text either person inserted is kept, and where both inserted at one point, the edit applied later goes first. The commit records the edits as applied, so every other editor replays them without guessing.
- **Undo.** Each person's undo removes only their own typing and keeps what others typed around it. Undo owns the plugin namespaces it changed, and within a namespace with declared fields each field, so undoing a line's text does not conflict with a later change of its speaker. Core text fields (`clip.name`, `track.name`, `marker.label`) merge on undo and redo in the same way.
- **Characters stay whole.** What changed is found between grapheme clusters, so a merge never separates a Hangul syllable written as jamo, a letter from its accent or an emoji sequence, and an edit cannot split a surrogate pair.
- **The field on screen.** Keep the text the field shows. On input, send the change against it, with the caret as `diffText`'s third argument: in "!!!" a keystroke after the first "!" and one after the last give the same text, and only the caret tells which one the user typed. Without it the edit is recorded at another "!", the caret and the document disagree about whose "!" it is, and the next keystroke lands among the other person's typing. Subscribe to `session.subscribe` for `{ type: "text", changes }` reports: each entry carries the exact moved `edits` turning `before` into `after` (already transformed past this session's pending typing), so `mapTextPosition(position, change.edits)` keeps the caret on the right side even when two people type identical characters at the same point at the same moment. For local changes such as undo, or when syncing after an input method finishes composing, fall back to `mapTextPosition(position, diffText(shown, text))` once the session has finished with a message (for example in a microtask after the last commit). While an input method is composing, wait until it ends.
- **Limits.** When a command's `base` no longer equals the document, what changed since `base` is found by comparing two strings. Where the text repeats around a concurrent change, the comparison may place that change at another occurrence of the same characters, and an edit then lands there; editors still converge, and no keystroke is lost or doubled. Comparing costs time in the length of the text and of the change, so declare lines and paragraphs as text, not whole documents. [Plan and measurements](plans/text-merge.md)

## Confirmation policy

Each session picks one policy for its own edits.

| Policy      | Connected                                                                                 | Disconnected                                                                                 |
| ----------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `queue`     | An edit applies at once and is confirmed later.                                           | Editing continues. Edits are sent after reconnecting.                                        |
| `online`    | As `queue`.                                                                               | Read-only. Unconfirmed edits roll back as one commit when `deadline` passes.                 |
| `confirmed` | An edit is [held](headless-editing.md#dispatch-gate) until accepted, then enters history. | Read-only. Held edits are discarded. A held edit unanswered for `deadline` is discarded too. |

A dispatch, undo or redo refused while read-only fails with the code `read-only` and the target `offline`. The host tells the session about its connection: `session.disconnect()` when it drops and `session.reconnect(transport)` with a new one.

## Delivery

- **Exactly once, in order.** Each session numbers its transactions. The sequencer applies an actor's transaction `n` only after `n − 1`. A resent transaction is answered again and never applied twice, which matters because a move by a delta is not idempotent.
- **Lost messages.** A session rejoins with `hello` when an answer is overdue (`retry`, 1 s by default), when it sees a gap in revisions, and every `poll` (5 s) while idle, in case the last entry was lost. It sends at most one `hello` per `retry` for gaps, and keeps an entry that arrives early until the ones before it come. The sequencer answers with the entries the session lacks and `joined`, or with a `snapshot` when it no longer holds them. A `joined` that arrives before those entries reconnects the session at once and settles its transactions when the entries arrive. Numbers the session will never send again count as processed, so an abandoned transaction cannot apply later.
- **Actors.** The sequencer issues each session's actor on its first `hello`, so the IDs two sessions generate cannot collide. `session.actor` names it.

## Reviewing transactions

`createSequencer({ review })` sees each transaction before it applies. Return `{ reject: reason }` to refuse it for the host's own reasons, such as who may edit a track, or `{ commands }` to apply other commands instead, such as a filled-in generated take. The accepted entry carries what the sequencer applied, and every session, the author included, replays that.

## Handing over the sequencer

`session.state()` and `sequencer.state()` return `{ project, actors, log }`: the confirmed document, each actor's last processed number and the retained entries. When the sequencer leaves, start the next one from the session with the highest `session.revision`, which holds every entry any session saw, and reconnect the sessions to it:

```js
const next = createSequencer({ id, project: best.state() });
```

Sessions resend what is still pending. The actor table keeps an entry that was already applied from applying again.

## Reports

`session.subscribe(listener)` reports `status`, the `pending` count, `text` changes as exact moved `TextEdit` lists for caret mapping, `rejected` transactions with the sequencer's code and reason, `dropped` ones that were never sent, transactions `settled` while out of contact, `rolled-back` and `discarded` edits, other sessions' `presence` and a `refused` hello for another project. `session.presence(state)` sends selection, playhead or any host field to the other sessions. It is not ordered or stored, and the last value wins.

`session.dispose()` stops syncing and leaves the visible editor as an ordinary editor.

## Example: tabs of one browser

Run `npm run example:vanilla` and open `/examples/sync/index.html` in several tabs. Each tab edits the same project through its own session. The tab that holds a Web Lock runs the sequencer and orders every tab's edits over a `BroadcastChannel`. Its own session talks to the sequencer inside the tab.

- **Handover.** When the leading tab closes, the browser hands the lock to another tab. That tab asks the others for their confirmed state, starts the next sequencer from the most advanced one, and announces itself, and the other tabs rejoin.
- **Policies.** Add `?policy=online` or `?policy=confirmed` to a tab's address to choose its policy, and `&deadline=` to set its deadline in milliseconds. **Go offline** simulates a dropped connection in a follower tab.
- **Script.** The **Line** field types into the selected clip's line, a text field of the example's `app.script` plugin. Type into it in two tabs at once.
- **Status.** The page shows the tab's role, actor, connection, pending count and confirmed revision, the other tabs' selections, and a log of the session's reports.

`npm run verify:shared` drives four tabs through Playwright with no backend. Two tabs edit at once and converge. A move made before seeing another tab's move to the same place is rejected and rolled out of its author's tab. A tab goes offline under `queue`, keeps editing and catches up. A tab under `online` loses an edit, goes offline, is refused further edits as read-only and rolls back at the deadline. A tab under `confirmed` holds an edit until the leader accepts it. Two tabs type into one line from the keyboard at once, at both ends and then at one point; one, offline, inserts Hangul while the other types an emoji. Both fields show the same line with each caret after its own typing, and one tab's undo removes only its keystrokes. Then the leading tab closes, another takes over, and every remaining tab ends on the same document. CI runs it. Pass `firefox` or `webkit` to `node examples/sync/verify.mjs` for the other engines.

## Checks

`npm test` runs the package's tests:

- **Convergence.** Under each policy, three sessions edit, undo and redo at random over links that lose, duplicate and reorder messages. Every editor ends equal to the sequencer. Every transaction is answered, and each applied once in its actor's order. Every document still opens.
- **Rewriting.** The same holds when the sequencer rewrites what it applies.
- **Shared records.** A session's two documents share every clip but the one its own unanswered edit changed.
- **Policies.** Edits made offline under `queue` are sent later. Under `online`, editing is read-only and rolls back at the deadline, and an earlier reconnect keeps the edits. Under `confirmed`, edits are held, enter history when accepted, and are discarded when disconnected or overdue.
- **Handover.** A successor sequencer keeps every entry any session saw and applies nothing twice.
- **Text.** Under each policy, three typists writing CJK, Hangul syllables and astral emoji type, backspace, move their carets, undo and redo in one line over lossy links, and drop and rejoin. Every editor ends equal to the sequencer, with a well-formed line in which no keystroke appears twice. With insertions only, the line holds exactly the base and every accepted keystroke; without disconnects, each typist's keystrokes stay in the order typed. One person's undo removes only their typing while the other keeps typing, and two words typed at one point stay whole.
- **Independence.** The core neither depends on nor imports the package.
