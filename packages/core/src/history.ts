import { defined } from "./invariant.ts";
import { requireEdit } from "./validation.ts";
import type {
  ClipPatch,
  DataPatch,
  HistoryLimits,
  MarkerPatch,
  TakePatch,
  TrackPatch,
} from "./types.ts";

export interface HistoryEntry {
  readonly forward: readonly ClipPatch[];
  readonly inverse: readonly ClipPatch[];
  readonly data: readonly DataPatch[];
  readonly inverseData: readonly DataPatch[];
  readonly markers?: readonly MarkerPatch[];
  readonly inverseMarkers?: readonly MarkerPatch[];
  readonly takes?: readonly TakePatch[];
  readonly inverseTakes?: readonly TakePatch[];
  readonly tracks?: readonly TrackPatch[];
  readonly inverseTracks?: readonly TrackPatch[];
  readonly trackOrder?: readonly string[];
  readonly inverseTrackOrder?: readonly string[];
}

/** A recorded transaction and where it stands. The commits that recorded and moved it share it. */
interface Slot {
  entry: HistoryEntry;
  bytes: number;
  /** Counts up with each record, to put an entry back among the others. */
  readonly order: number;
  /** Its undos and redos so far. It is done after an even number of them and undone after an odd. */
  moves: number;
  /** Moves forgotten below a later one, the record's included as 0. */
  readonly forgotten: Set<number>;
  /**
   * `cleared` when a later transaction cleared it from redo. Only a commit still refers to it
   * then, and `null` when it is gone for good.
   */
  at: "past" | "future" | "cleared" | null;
  /** The history it belongs to: `clear` starts another. */
  readonly era: object;
}

/** What one commit did to an entry: recorded it, for move 0, or undid or redid it. */
export interface HistoryMove {
  readonly slot: Slot;
  readonly index: number;
  forgotten: boolean;
}

/** Whether a move is an undo, whose commit goes from the entry's result back to its start. */
export const undoes = (move: HistoryMove): boolean => move.index % 2 === 1;

export interface History {
  readonly undoDepth: number;
  readonly redoDepth: number;
  readonly estimatedBytes: number;
  peek(mode: "undo" | "redo"): HistoryEntry | undefined;
  /** Moves the newest entry across. The caller has checked that it exists. */
  advance(mode: "undo" | "redo"): HistoryMove;
  /** Records an entry, or returns undefined when limits keep nothing. */
  record(entry: HistoryEntry): HistoryMove | undefined;
  /** Replaces the records of a move's entry where it stands. Returns whether a stack holds it. */
  amend(move: HistoryMove, next: HistoryEntry): boolean;
  /** Puts an entry where it would be without the move. Returns whether that changed a stack. */
  forget(move: HistoryMove): boolean;
  discard(direction: "undo" | "redo"): boolean;
  clear(): void;
}

// Approximate logical payload size. Immutable children are cheap to reweigh.
// Shared values may be counted multiple times; this is not a measurement of heap size.
function estimator(): (value: unknown) => number {
  const sizes = new WeakMap<object, number>();
  function bytes(value: unknown): number {
    if (typeof value === "string") return 16 + value.length * 2;
    if (value === null || typeof value !== "object") return 8;
    const cached = sizes.get(value);
    if (cached !== undefined) return cached;
    let size = 32;
    for (const [key, item] of Object.entries(value)) size += 8 + key.length * 2 + bytes(item);
    sizes.set(value, size);
    return size;
  }
  return bytes;
}

export function createHistory(options: HistoryLimits = {}): History {
  requireEdit(
    options !== null && typeof options === "object" && !Array.isArray(options),
    "invalid-history",
    null,
    "Expected history options",
  );
  const { maxEntries = 200, maxBytes = 16 * 1024 * 1024 } = options;
  requireEdit(
    Number.isSafeInteger(maxEntries) &&
      maxEntries >= 0 &&
      Number.isSafeInteger(maxBytes) &&
      maxBytes >= 0,
    "invalid-history",
    null,
    "History limits must be nonnegative safe integers",
  );
  const past: Slot[] = [];
  const future: Slot[] = [];
  const weigh = estimator();
  let estimatedBytes = 0;
  let order = 0;
  let era = {};

  function evict(): void {
    // One atomic edit may exceed the byte budget. Keep the newest edit intact.
    while (past.length > 1 && (past.length > maxEntries || estimatedBytes > maxBytes)) {
      const oldest = defined(past.shift(), "oldest entry");
      estimatedBytes -= oldest.bytes;
      oldest.at = null;
    }
  }
  function remove(slot: Slot): boolean {
    const stack = slot.at === "past" ? past : slot.at === "future" ? future : [];
    const index = stack.indexOf(slot);
    if (index < 0) return false;
    stack.splice(index, 1);
    estimatedBytes -= slot.bytes;
    return true;
  }

  return {
    get undoDepth() {
      return past.length;
    },
    get redoDepth() {
      return future.length;
    },
    get estimatedBytes() {
      return estimatedBytes;
    },
    peek: (mode) => (mode === "undo" ? past : future).at(-1)?.entry,
    advance(mode) {
      const slot = defined((mode === "undo" ? past : future).pop(), mode + " entry");
      slot.at = mode === "undo" ? "future" : "past";
      (mode === "undo" ? future : past).push(slot);
      return { slot, index: ++slot.moves, forgotten: false };
    },
    record(entry) {
      const bytes = maxEntries && maxBytes ? weigh(entry) : 0;
      for (const slot of future) {
        estimatedBytes -= slot.bytes;
        slot.at = "cleared";
      }
      future.length = 0;
      if (!bytes) return undefined;
      const slot: Slot = {
        entry,
        bytes,
        order: order++,
        moves: 0,
        forgotten: new Set(),
        at: "past",
        era,
      };
      past.push(slot);
      estimatedBytes += bytes;
      evict();
      return { slot, index: 0, forgotten: false };
    },
    amend({ slot, forgotten }, next) {
      if (forgotten || slot.at === null) return false;
      const bytes = weigh(next);
      const held = slot.at !== "cleared";
      if (held) estimatedBytes += bytes - slot.bytes;
      slot.entry = next;
      slot.bytes = bytes;
      return held;
    },
    forget(move) {
      const { slot, index } = move;
      if (move.forgotten || slot.at === null || slot.era !== era) return false;
      move.forgotten = true;
      // The last move left decides, so forgetting an undo below its redo moves nothing.
      slot.forgotten.add(index);
      while (slot.forgotten.delete(slot.moves)) slot.moves--;
      // An undo needs a record or a redo below it, or it undid nothing.
      let done = slot.moves % 2 === 1 ? slot.moves - 1 : slot.moves;
      while (done >= 0 && slot.forgotten.has(done)) done -= 2;
      if (done < 0) {
        const held = remove(slot);
        slot.at = null;
        return held;
      }
      const to = slot.moves === done ? "past" : "future";
      if (slot.at === to || (slot.at === "cleared" && to === "future")) return false;
      const held = remove(slot);
      slot.at = to;
      const stack = to === "past" ? past : future;
      const at = stack.findIndex((other) =>
        to === "past" ? other.order > slot.order : other.order < slot.order,
      );
      stack.splice(at < 0 ? stack.length : at, 0, slot);
      estimatedBytes += slot.bytes;
      evict();
      return held || stack.includes(slot);
    },
    discard(direction) {
      requireEdit(
        direction === "undo" || direction === "redo",
        "invalid-history",
        null,
        "Choose undo or redo",
      );
      const slot = (direction === "undo" ? past : future).pop();
      if (!slot) return false;
      estimatedBytes -= slot.bytes;
      slot.at = null;
      return true;
    },
    clear() {
      past.length = 0;
      future.length = 0;
      estimatedBytes = 0;
      era = {};
    },
  };
}
