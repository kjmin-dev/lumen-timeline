import { commands } from "@lumen-timeline/core";
import type { Clip, ClipPatch, EditCommand, EditResult, Editor, Tick } from "@lumen-timeline/core";
import type { ResolvedUiLabels } from "./config.ts";
import { fillTemplate } from "./track-headers.ts";

export interface ClipActionOptions {
  readonly editor: Editor;
  readonly readOnly: () => boolean;
  readonly playhead: () => Tick;
  /** A clip as the view places it: an open one as far as its stream reaches. */
  readonly placed: (clip: Clip) => Clip;
  readonly report: (result: EditResult) => EditResult;
  readonly refuse: (reason: string) => void;
  readonly announce: (text: string) => void;
  readonly uiLabels: () => ResolvedUiLabels;
}

/** Edits of the selected clips as a whole. Each returns whether it did anything. */
export interface ClipActions {
  remove(): boolean;
  copy(): boolean;
  cut(): boolean;
  paste(): boolean;
  duplicate(): boolean;
  selectAll(): boolean;
}

// Copied clips, kept with their editor: every view of a project shares them, a
// remount keeps them, and another project, which lacks their takes and tracks,
// never sees them.
const clipboards = new WeakMap<Editor, readonly Clip[]>();

/** The clip fields an `add-clip` command takes. A host's own fields are not among them. */
const added: ReadonlySet<string> = new Set([
  "id",
  "trackId",
  "name",
  "color",
  "kind",
  "start",
  "duration",
  "contentIn",
  "rate",
  "gain",
  "contentBounds",
  "source",
  "takeIds",
  "activeTakeId",
  "continuityId",
  "extensions",
]);

/** A random name for the IDs this view makes, in the form of an unnamed editor's. */
function randomName(): string {
  const digits = crypto.getRandomValues(new Uint32Array(2));
  return Array.from(digits, (n) => n.toString(36).padStart(7, "0").slice(-6)).join("");
}

/** Where clips start and end together. */
function spanOf(clips: readonly Clip[]): { readonly start: Tick; readonly end: Tick } {
  let start = Infinity;
  let end = -Infinity;
  for (const clip of clips) {
    start = Math.min(start, clip.start);
    end = Math.max(end, clip.start + clip.duration);
  }
  return { start, end };
}

export function createClipActions(options: ClipActionOptions): ClipActions {
  const { editor, readOnly, playhead, placed, report, refuse, announce, uiLabels } = options;
  const own = { name: "", count: 0 };

  function selected(): readonly Clip[] {
    const ids = new Set(editor.session.getSelection());
    return ids.size ? editor.getSnapshot().clips.filter((clip) => ids.has(clip.id)) : [];
  }
  function say(template: string, clips: readonly Clip[]): void {
    const [only] = clips;
    announce(
      fillTemplate(template, {
        clips:
          clips.length === 1 && only
            ? (only.name ?? only.id)
            : fillTemplate(uiLabels().clipCount, { count: clips.length }),
      }),
    );
  }
  // Whether an edit went through, or waits for a gate that will commit it.
  const accepted = (result: EditResult): boolean => {
    report(result);
    return result.ok || result.held === true;
  };

  /**
   * A copy stands on its own, so the copy of a clip that follows its stream
   * ends where the clip reached: two clips cannot both be the one that grows.
   */
  function snapshotOf(clip: Clip): Clip {
    if (clip.open !== true) return clip;
    const { open: _open, ...closed } = placed(clip);
    return Object.freeze(closed);
  }

  /**
   * The edit that adds copies of `clips`, `delta` later. The editor names the
   * new clips itself, from its actor, so collaborating editors never clash.
   * `add-clip` leaves out fields a host keeps on its clips; copies that carry
   * some go in as whole records instead, under random names.
   */
  function insertion(clips: readonly Clip[], delta: Tick): EditCommand | EditCommand[] {
    if (clips.every((clip) => Object.keys(clip).every((key) => added.has(key))))
      return clips.map((clip) => {
        const { id: _id, open: _open, ...fields } = clip;
        return commands.addClip({ clip: { ...fields, start: clip.start + delta } });
      });
    const taken = new Set(editor.getSnapshot().clips.map((clip) => clip.id));
    own.name ||= randomName();
    let follows: string | undefined;
    const clipPatches = clips.map((clip): ClipPatch => {
      let id;
      do id = own.name + "-" + ++own.count;
      while (taken.has(id));
      const after = Object.freeze({ ...clip, id, start: clip.start + delta });
      const patch = { id, before: undefined, after, ...(follows === undefined ? {} : { follows }) };
      follows = id;
      return patch;
    });
    return commands.replay({ clipPatches });
  }
  function insert(clips: readonly Clip[], delta: Tick, template: string): boolean {
    // A whole record is not checked against the lock as other edits are.
    const tracks = new Set(clips.map((clip) => clip.trackId));
    if (editor.getSnapshot().tracks.some((t) => t.locked === true && tracks.has(t.id))) {
      refuse("Track is locked");
      return false;
    }
    const result = editor.dispatch(insertion(clips, delta));
    if (!accepted(result)) return false;
    if (result.ok && !result.unchanged) {
      editor.session.select(result.createdIds);
      say(template, clips);
    }
    return true;
  }
  function drop(clips: readonly Clip[], template: string): boolean {
    if (readOnly() || !clips.length) return false;
    const result = editor.dispatch(clips.map(({ id }) => commands.removeClip({ clipId: id })));
    if (!accepted(result)) return false;
    if (result.ok) say(template, clips);
    return true;
  }
  return {
    remove: () => drop(selected(), uiLabels().clipsDeleted),
    copy() {
      const clips = selected();
      if (!clips.length) return false;
      clipboards.set(editor, clips.map(snapshotOf));
      say(uiLabels().clipsCopied, clips);
      return true;
    },
    cut() {
      const clips = selected();
      const copies = clips.map(snapshotOf);
      if (!drop(clips, uiLabels().clipsCut)) return false;
      clipboards.set(editor, copies);
      return true;
    },
    paste() {
      const clips = clipboards.get(editor);
      if (readOnly() || !clips?.length) return false;
      return insert(clips, Math.round(playhead()) - spanOf(clips).start, uiLabels().clipsPasted);
    },
    duplicate() {
      const clips = selected().map(snapshotOf);
      if (readOnly() || !clips.length) return false;
      const { start, end } = spanOf(clips);
      return insert(clips, end - start, uiLabels().clipsDuplicated);
    },
    selectAll() {
      const { clips } = editor.getSnapshot();
      editor.session.select(clips.map((clip) => clip.id));
      if (clips.length) say(uiLabels().clipsSelected, clips);
      return clips.length > 0;
    },
  };
}
