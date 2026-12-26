// The project behind the music session example: a song of twenty-two bars at 100 BPM, with a
// rhythm section, a lead vocal recorded in several takes and backing harmonies. The tracks are
// recordings cut to the bar, so a region plays the bars of its track that it sits on.
import type { Project } from "@lumen-timeline/core";
import { loadRecordings, type Recordings, sec } from "./shared.tsx";

export const BPM = 100;
export const BEAT = 60 / BPM;
export const BAR = BEAT * 4;
export const BARS = 22;

/** The tick at the top of a bar, counted from 1. */
export const barTick = (bar: number): number => sec((bar - 1) * BAR);

/** One recording per instrument, from bar 1 to the end of the song. */
const INSTRUMENTS = ["keys", "bass", "drums"] as const;
/** One recording per vocal part, from the bar the part starts on. */
const VOCALS = ["verse-1", "verse-2", "verse-3", "chorus-1", "chorus-2", "harmony"] as const;

/** Loads every track, or rejects: a song with a part missing is not worth playing. */
export async function loadSessionAssets(): Promise<Recordings> {
  const ids = [...INSTRUMENTS, ...VOCALS];
  const recordings = await loadRecordings("session", ids);
  const missing = ids.filter((id) => !recordings.left.has(id));
  if (missing.length) throw new Error(`Missing session recordings: ${missing.join(", ")}`);
  return recordings;
}

export function createSessionProject(): Project {
  const section = (
    id: string,
    name: string,
    track: (typeof INSTRUMENTS)[number],
    bar: number,
    bars: number,
  ) => ({
    id,
    name,
    trackId: track,
    kind: "audio",
    start: barTick(bar),
    duration: sec(bars * BAR),
    contentIn: 0,
    source: { assetId: track, streamId: "mono", sourceAtContentZero: barTick(bar) },
  });
  const take = (id: string, label: string, asset: (typeof VOCALS)[number]) => ({
    id,
    label,
    assetId: asset,
    streamId: "mono",
    sourceAtContentZero: 0,
  });
  const eight = sec(8 * BAR);
  return {
    schemaVersion: 2,
    duration: barTick(BARS + 1),
    // The recordings are mixed for these faders.
    tracks: [
      { id: "lead", name: "Lead vox", overlap: "exclusive", gain: 1 },
      { id: "harmony", name: "Harmony", gain: 0.7 },
      { id: "keys", name: "Rhodes", gain: 0.8 },
      { id: "bass", name: "Bass", gain: 0.8 },
      { id: "drums", name: "Drums", gain: 0.7 },
    ],
    clips: [
      {
        id: "vox-verse",
        name: "Verse",
        trackId: "lead",
        kind: "audio",
        start: barTick(5),
        duration: eight,
        contentIn: 0,
        takeIds: ["verse-t1", "verse-t2", "verse-t3"],
        activeTakeId: "verse-t2",
      },
      {
        id: "vox-chorus",
        name: "Chorus",
        trackId: "lead",
        kind: "audio",
        start: barTick(13),
        duration: eight,
        contentIn: 0,
        takeIds: ["chorus-t1", "chorus-t2"],
        activeTakeId: "chorus-t1",
      },
      {
        id: "harmony-chorus",
        name: "Chorus stack",
        trackId: "harmony",
        kind: "audio",
        start: barTick(13),
        duration: eight,
        contentIn: 0,
        source: { assetId: "harmony", streamId: "mono", sourceAtContentZero: 0 },
      },
      section("keys-a", "Rhodes", "keys", 1, 12),
      section("keys-b", "Rhodes · chorus", "keys", 13, 10),
      section("bass-a", "Pickup", "bass", 3, 2),
      section("bass-b", "Verse line", "bass", 5, 8),
      section("bass-c", "Chorus line", "bass", 13, 10),
      section("drums-a", "Hats", "drums", 1, 4),
      section("drums-b", "Verse groove", "drums", 5, 8),
      section("drums-c", "Chorus groove", "drums", 13, 9),
    ],
    takes: [
      take("verse-t1", "Take 1", "verse-1"),
      take("verse-t2", "Take 2", "verse-2"),
      take("verse-t3", "Take 3", "verse-3"),
      take("chorus-t1", "Take 1", "chorus-1"),
      take("chorus-t2", "Take 2", "chorus-2"),
    ],
    markers: [
      { id: "intro", start: barTick(1), duration: sec(4 * BAR), label: "Intro", color: "#8493a8" },
      { id: "verse", start: barTick(5), duration: eight, label: "Verse", color: "#5aa9e6" },
      { id: "chorus", start: barTick(13), duration: eight, label: "Chorus", color: "#e6a23c" },
      { id: "outro", start: barTick(21), duration: sec(2 * BAR), label: "Outro", color: "#8493a8" },
    ],
  };
}
