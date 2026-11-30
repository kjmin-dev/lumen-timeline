# Text that several people type into

**Status.** Delivered in [#71](https://github.com/kjmin-dev/lumen-timeline/pull/71). [Sync guide](../sync.md#text-typed-by-several-people) · [Plugins](../plugins-and-persistence.md#write-a-plugin)

**User outcome.** Two people type into the same script line at once, in two editors of a shared session: one fixes the start while the other finishes the end, or both type at the same point. Both keep every keystroke, both end on the same line, and each one's undo removes only their own typing. A Korean syllable, an accented letter or an emoji is never cut in two by the merge. A line typed by one person alone, a saved project and an editor without the sync package work as before. [Shared sessions](shared-sessions.md#outside-the-document)

**Starting point.** After #68. The [shared sessions plan](shared-sessions.md) left text to a later plan: entity data and plugin payloads replace whole values, so two people typing into one line keep one person's typing, and undoing a keystroke after someone else typed in the same line conflicts. A plugin declares a namespace, a version, validation, migration and a split policy, but nothing about the fields of its payload.

## Scope

- **Plugin fields only.** A plugin declares which fields of its payload are text. Core fields such as a clip's `name` and the host's entity data keep replacing whole values; a host that wants a merged string puts it in a plugin payload.
- **Lines, not documents.** The merge finds what changed by comparing two versions of one field. That is cheap for a line or a paragraph and grows with the length of the text and the amount that changed.
- **The order still comes from one participant.** Text merges inside the existing sequencer order. A merge with no deciding participant, such as long offline work merged peer to peer, stays out of scope, as in the shared sessions plan.

## Approach

- **Declaration.** `definePlugin({ fields: { text: { type: "text" }, speaker: { type: "value" } } })`. A declared payload is an object, and a text field holds a string or is absent. The declaration also makes each field of the payload its own value in history (below).
- **Edits by range.** `commands.editText({ target, id, namespace, field, base, edits })` carries the text the author saw and the ranges they replaced, `{ from, to, insert }` in UTF-16 code units, as `selectionStart` counts them. A range that splits a surrogate pair, or inserts one half of one, is refused with `invalid-text-edit`.
- **Applying against a later text.** When the field no longer equals `base`, the core recovers what changed since with a difference between `base` and the current text, and moves the edits past it in the manner of operational transformation: text inserted by either side survives a deletion by the other, and where both insert at one point, the edit being applied goes first. [Differential synchronization](https://neil.fraser.name/writing/sync/) · [Operational transformation](https://en.wikipedia.org/wiki/Operational_transformation)
- **Recorded as applied.** The commit records the command with `base` set to the text it changed and the edits moved onto it, as a split is recorded by `atContent`. Every other editor at that revision therefore applies it without computing a difference, so convergence never depends on how a difference was found.
- **Clusters.** The difference is taken between grapheme clusters (`Intl.Segmenter`), so a merge never separates a jamo syllable, a letter and its combining marks or an emoji sequence. Segmentation can change between Unicode versions; since only the sequencer computes the merge that every editor then replays, two browsers with different tables still converge.
- **History.** Undo, redo and `replay` own the extension namespaces they changed, rather than the whole `extensions` map, and within a namespace with declared fields, each field. A text field changed since merges the same way: undoing a keystroke removes that keystroke and keeps everything typed around it since. Text a redo would insert that already stands at its place is not inserted again, which covers a redo the session gave up on that still reached the document.
- **Sync.** The sequencer and each session take the same `plugins`, so the sequencer validates payloads and merges text in the undos and redos it orders. The protocol is unchanged.

### Why not character identities

A sequence CRDT gives every character an identity, which removes all guessing about who typed what, but the payload would no longer be a plain string: validators, saved files, migrations and every host reading `value.text` would see the CRDT's structure instead. Keeping the string and the existing sequencer order costs one known ambiguity: where text repeats around a concurrent change, the difference may attribute it to another occurrence of the same characters. Such an edit then lands at that occurrence. The two editors still converge, no keystroke is lost or doubled, and with distinct surroundings the result is exact.

## Pull requests

| PR  | Scope                                                                                                                                | Gate                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #71 | Field declarations, `edit-text`, `diffText`, `mergeText`, `mapTextPosition`, history by namespace and field, sync `plugins`, example | `packages/core/test/text.test.ts`: the difference is a smallest one by cluster and never splits one; 2,000 seeded merges with distinct characters equal a model of both edits by position; clusters stay whole; edits are refused for range, overlap, surrogates and declaration; undo and redo keep others' typing and other fields. `packages/sync/test/text.test.ts`: below. `verify:shared` in three engines. `npm run check`. |

## Gates

- **Convergence under each policy.** Three typists in CJK, Hangul syllables and astral emoji type, backspace, move the caret, undo and redo in one line over links that lose, duplicate and reorder messages, and drop and rejoin. Every editor ends equal to the sequencer, the line is well-formed and no keystroke appears twice.
- **Every keystroke kept.** With insertions only, the line holds exactly the base and every character the sequencer accepted, and the base in its order.
- **Order.** Without disconnects, each typist's characters keep the order they were typed in. With them, under `online` and `confirmed`, an edit rolled back or discarded locally that had already reached the sequencer comes back after the typist typed on at the same caret, so it can land after that typing; the test runs that case without the order check.
- **Undo.** Two people type into one line at once; one undoes everything they typed while the other keeps typing, then the other undoes theirs. Each undo removes only its own characters, under each policy.
- **Same point.** Two people typing a word each at one point keep both words whole.
- **Browser.** Two tabs type into one line from the keyboard, at both ends and at one point, then one offline under `queue` inserts Hangul while the other types an emoji; both fields show the converged line with each caret after its own typing, and one tab's undo removes only its keystrokes. Chromium, Firefox and WebKit.

## Measured

`mergeText` on an Apple M2 Pro with Node 24, a line with one concurrent insertion elsewhere: 15 µs at 80 characters, 50 µs at 400 and 0.23 ms at 2,000. With every tenth character changed by the other side, 0.05, 0.19 and 2 ms. An editor whose field still equals `base`, as every editor replaying the sequencer's order does, computes no difference at all.

## Follow-ups

- **Carets at an exact tie.** A host that keeps a caret by mapping it through `diffText` of the text before and after cannot tell two identical characters typed at the same point at the same moment apart, so its caret can land on the wrong side of the other person's character. A session that reported each field's change as the moved edits would let a host map exactly.
- **Core text fields.** A clip's `name` or a marker's `label` could be declared text in the same way, if hosts want to type into them together.
