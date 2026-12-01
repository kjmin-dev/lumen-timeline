// The project both macOS checks mount in examples/vanilla/lab.html: three
// tracks (one locked), a clip with two takes, a long clip on the locked track
// and a marker, with a transport that a check can play frame by frame. It runs
// in the page and must stay self-contained.
export async function mountLab(token) {
  document.title = token;
  const { createEditor, TICKS_PER_SECOND: hz } = await import("@lumen-timeline/core");
  const { mountTimeline } = await import("@lumen-timeline/timeline");
  const take = (id, label) => ({
    id,
    label,
    assetId: id,
    streamId: "mono",
    sourceAtContentZero: 0,
  });
  const editor = createEditor({
    project: {
      schemaVersion: 2,
      duration: 20 * hz,
      tracks: [
        { id: "voice", name: "Voice" },
        { id: "bed", name: "Bed", locked: true },
        { id: "fx", name: "Effects" },
      ],
      clips: [
        {
          id: "line",
          name: "Line",
          trackId: "voice",
          kind: "audio",
          start: 2 * hz,
          duration: 4 * hz,
          contentIn: 0,
          takeIds: ["a", "b"],
          activeTakeId: "a",
        },
        {
          id: "music",
          name: "Music",
          trackId: "bed",
          kind: "audio",
          start: 0,
          duration: 18 * hz,
          contentIn: 0,
        },
      ],
      takes: [take("a", "First"), take("b", "Second")],
      markers: [{ id: "m", start: 8 * hz, label: "Turn" }],
    },
  });
  let state = { playing: false, presentedTick: 3 * hz, requestedTick: null };
  const listeners = new Set();
  const set = (next) => {
    state = { ...state, ...next };
    for (const fn of listeners) fn(state);
  };
  const transport = {
    snapshot: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    play: () => set({ playing: true }),
    pause: () => set({ playing: false }),
    seek: (tick) => set({ presentedTick: tick }),
  };
  // Playback as a transport reports it: a new position every frame.
  const playFor = (ms) =>
    new Promise((resolve) => {
      set({ playing: true });
      const start = performance.now();
      const origin = state.presentedTick;
      const step = (now) => {
        if (now - start >= ms) {
          set({ playing: false });
          resolve();
          return;
        }
        set({ presentedTick: origin + Math.round(((now - start) / 1000) * hz) });
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  const view = mountTimeline(document.querySelector("#lab"), {
    editor,
    transport,
    renderer: "canvas2d",
    pixelsPerSecond: 40,
    snap: { gridTicks: hz },
  });
  window.lab = { editor, view, transport, playFor, hz };
}
