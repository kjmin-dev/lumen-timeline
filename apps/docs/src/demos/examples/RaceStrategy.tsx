// Example screen: a race strategist's desk. Each driver is a track, each set of tyres a clip and
// each stop the cut between two, so moving a stop is rolling a cut. The race is run again at
// every move of the pointer, from what the drag would commit, and everything on the screen
// follows: the cars, the running order, the gaps and the finish.
import type { Clip, Editor, ProjectSnapshot, Tick } from "@lumen-timeline/core";
import { Timeline, useEditorSelector } from "@lumen-timeline/react";
import type {
  ClipStyleFn,
  OverlayRenderContext,
  OverlayRenderer,
  TimelineChrome,
  TimelineEvents,
  TimelineView,
  TrackHeaderRenderer,
} from "@lumen-timeline/timeline";
import {
  type KeyboardEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createClockTransport, type ClockTransport } from "../fixtures.ts";
import { HUES, type HueColors } from "../palette.ts";
import { DEMO_FONTS, type Scheme, useSiteScheme } from "../scheme.ts";
import { type Circuit, COLORS, createCircuit, PROFILE } from "./race-circuit.ts";
import {
  addStop,
  compoundOf,
  CONTROL,
  createRaceEditor,
  fitTyres,
  LAP,
  LAP_SECONDS,
  moveStop,
  planBest,
  planOf,
  RACE,
  removeStop,
  SAFETY_CAR,
  stintAt,
  stopOf,
  toggleSafetyCar,
} from "./race-data.ts";
import {
  type Compound,
  COMPOUNDS,
  DRIVERS,
  gaps,
  LAPS,
  type Race,
  simulate,
  type Standing,
  standings,
  timeAt,
  wearOf,
  whereabouts,
} from "./race-model.ts";
import {
  HistoryButtons,
  Icon,
  PlayButton,
  Readout,
  usePauseWhenHidden,
  usePlayhead,
  usePlaying,
  useTimelineView,
  ZoomButtons,
} from "./shared.tsx";

const CHROME: TimelineChrome = {
  toolbar: false,
  editToolbar: false,
  markerEditor: false,
  status: false,
  clipToolbar: false,
  takeLanes: false,
  trackControls: false,
  trackRename: false,
  trackReorder: false,
};
// Tall enough for a stint's name above how worn its tyres are.
const LAYOUT = { laneHeight: 33, rowInset: 1 } as const;
const LABELS = { tracks: "Laps" } as const;
/** The lap the example opens on: the stops have begun, and the safety car is about to come out. */
const OPENS_AT = 11.7;
const SPEEDS = [0.5, 1, 2] as const;
const NAMES: Readonly<Record<string, string>> = Object.fromEntries(
  DRIVERS.map(({ id, name }) => [id, name]),
);

// Tyres are red, yellow and white, as they are trackside.
const RED: Readonly<Record<Scheme, HueColors>> = {
  dark: { fill: "#4b1f22", stripe: "#ff8b8b", waveform: "#ff8b8b", text: "#ffe1e0" },
  light: { fill: "#ffe8e7", stripe: "#d9363e", waveform: "#d9363e", text: "#6b171c" },
};
const WHITE: Readonly<Record<Scheme, HueColors>> = {
  dark: { fill: "#2c2f36", stripe: "#d3d8e2", waveform: "#d3d8e2", text: "#f1f3f7" },
  light: { fill: "#eceef2", stripe: "#7b818e", waveform: "#7b818e", text: "#30343c" },
};
const tyreColors = (scheme: Scheme): Readonly<Record<Compound, HueColors>> => ({
  soft: RED[scheme],
  medium: HUES[scheme].amber,
  hard: WHITE[scheme],
});
const TYRE_NAMES: Readonly<Record<Compound, string>> = {
  soft: "Soft",
  medium: "Medium",
  hard: "Hard",
};

const colorOf = (driverId: string, scheme: Scheme): string => COLORS[driverId]?.[scheme] ?? "#888";
const lapOf = (tick: Tick): number => tick / LAP;
const lapLabel = (tick: Tick): string => String(Math.round(lapOf(tick)));
/** The lap being run, counted from 1 as on a timing screen. */
const currentLap = (tick: Tick): string => String(Math.min(LAPS, Math.floor(lapOf(tick)) + 1));
/** Race time as `m:ss`. */
function raceClock(race: Race, tick: Tick): string {
  const seconds = Math.floor(timeAt(race, lapOf(tick)));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** A ruler line every lap where they fit, and every two, five or ten where they do not. */
function gridSpacing(pixelsPerSecond: number): Tick {
  const lap = LAP_SECONDS * pixelsPerSecond;
  return LAP * (lap >= 26 ? 1 : lap >= 14 ? 2 : lap >= 6 ? 5 : 10);
}

// ------------------------------------------------------------------- session

interface RaceSession {
  readonly editor: Editor;
  readonly transport: ClockTransport;
  /** The race a project plans, with the clips a drag holds where it would leave them. */
  readonly raceOf: (snapshot: ProjectSnapshot, dragged: readonly Clip[]) => Race;
  readonly dispose: () => void;
}

function createRaceSession(): RaceSession {
  const editor = createRaceEditor();
  const transport = createClockTransport(RACE);
  transport.seek(Math.round(OPENS_AT * LAP));
  editor.session.select(["vane-2"]);
  // The overlay, the circuit and React ask for the same races within a frame: the one planned,
  // and while something is dragged the one it would make.
  const planned = new WeakMap<ProjectSnapshot, Race>();
  let trial: { snapshot: ProjectSnapshot; dragged: readonly Clip[]; race: Race } | null = null;
  const session = {
    editor,
    transport,
    raceOf(snapshot: ProjectSnapshot, dragged: readonly Clip[]): Race {
      if (dragged.length === 0) {
        const race = planned.get(snapshot) ?? simulate(planOf(snapshot.clips));
        planned.set(snapshot, race);
        return race;
      }
      if (trial?.snapshot !== snapshot || trial.dragged !== dragged)
        trial = { snapshot, dragged, race: simulate(planOf(snapshot.clips, dragged)) };
      return trial.race;
    },
    dispose() {
      transport.dispose();
      editor.dispose();
      if (window.lumenExample === session) delete window.lumenExample;
    },
  };
  window.lumenExample = session;
  return session;
}

const NONE: readonly Clip[] = [];

// --------------------------------------------------------------------- tower

/**
 * The timing tower: the order on the road at the playhead, and where each car will finish. While
 * a stop is dragged, the finish says how far it moves each of them.
 */
function Tower({
  race,
  committed,
  transport,
  scheme,
  selected,
  onSelect,
}: {
  race: Race;
  /** The race as planned, without the drag. */
  committed: Race;
  transport: ClockTransport;
  scheme: Scheme;
  selected: string | null;
  onSelect: (driverId: string) => void;
}): ReactElement {
  const [order, setOrder] = useState<readonly Standing[]>([]);
  const latest = useRef(race);
  latest.current = race;
  const asked = useRef(0);
  const read = useCallback((tick: Tick) => {
    setOrder(standings(latest.current, lapOf(tick), PROFILE));
  }, []);
  useEffect(() => read(transport.snapshot().presentedTick), [read, transport, race]);
  // Ten readings a second are as many as anyone reads.
  usePlayhead(transport, (tick) => {
    const now = performance.now();
    if (transport.snapshot().playing && now - asked.current < 100) return;
    asked.current = now;
    read(tick);
  });

  // A row that changes place slides there.
  const list = useRef<HTMLOListElement>(null);
  const tops = useRef(new Map<string, number>());
  const sequence = order.map(({ id }) => id).join();
  useLayoutEffect(() => {
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (const row of list.current?.querySelectorAll<HTMLElement>("[data-driver]") ?? []) {
      const id = row.dataset["driver"] ?? "";
      const before = tops.current.get(id);
      tops.current.set(id, row.offsetTop);
      if (still || before === undefined || before === row.offsetTop) continue;
      row.animate(
        [{ transform: `translateY(${before - row.offsetTop}px)` }, { transform: "none" }],
        { duration: 260, easing: "cubic-bezier(0.2, 0.7, 0.2, 1)" },
      );
    }
  }, [sequence]);

  return (
    <section className="race-tower" aria-label="Running order">
      <header aria-hidden="true">
        <span>Running order</span>
        <span>Gap</span>
        <span>Finish</span>
      </header>
      <ol ref={list}>
        {order.map(({ id, gap }, index) => {
          const place = race.order.indexOf(id) + 1;
          const gained = committed.order.indexOf(id) + 1 - place;
          return (
            <li key={id} data-driver={id} data-selected={id === selected || undefined}>
              <button type="button" onClick={() => onSelect(id)}>
                <b>{index + 1}</b>
                <i style={{ background: colorOf(id, scheme) }} />
                <strong>{NAMES[id]}</strong>
                <span>{index === 0 ? "Leader" : `+${gap.toFixed(1)}`}</span>
                <em data-first={place === 1 || undefined} data-race-finish={place}>
                  {gained !== 0 && (
                    <small data-gain={gained > 0}>
                      {gained > 0 ? "▲" : "▼"}
                      {Math.abs(gained)}
                    </small>
                  )}
                  P{place}
                </em>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

// -------------------------------------------------------------------- drawing

/** The gaps to the leader, lap by lap, over the same laps as the timeline below. */
function drawGaps(
  canvas: HTMLCanvasElement,
  { pixelAt, width }: Pick<OverlayRenderContext, "pixelAt" | "width">,
  {
    race,
    committed,
    selected,
    scheme,
    tick,
  }: {
    race: Race;
    committed: Race;
    selected: string | null;
    scheme: Scheme;
    tick: Tick;
  },
): void {
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  const height = canvas.clientHeight;
  const gutter = canvas.clientWidth - width;
  const [wide, tall] = [Math.round(canvas.clientWidth * ratio), Math.round(height * ratio)];
  const ctx = canvas.getContext("2d");
  if (!ctx || wide === 0 || tall === 0) return;
  if (canvas.width !== wide || canvas.height !== tall) {
    canvas.width = wide;
    canvas.height = tall;
  }
  const dark = scheme === "dark";
  const faint = dark ? "#8a8f98" : "#6b6d75";
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, canvas.clientWidth, height);

  const lines = new Map(DRIVERS.map(({ id }) => [id, gaps(race, id)]));
  // The scale follows the race as planned, so a drag moves the lines and not the scale.
  const widest = Math.max(...DRIVERS.flatMap(({ id }) => gaps(committed, id)));
  const most = Math.max(20, Math.ceil(widest / 10) * 10);
  const [top, foot] = [11, height - 9];
  // Seconds near the front are drawn larger: that is where places change hands.
  const y = (gap: number): number => top + Math.min(1.03, gap / most) ** 0.6 * (foot - top);

  ctx.font = DEMO_FONTS.rulerFont;
  ctx.textBaseline = "middle";
  ctx.fillStyle = faint;
  ctx.textAlign = "left";
  ctx.fillText("Gap to leader", 16, top + 1);
  ctx.textAlign = "right";
  ctx.lineWidth = 1;
  ctx.strokeStyle = dark ? "#ffffff12" : "#00000012";
  for (const gap of [0, 5, 20, 40, 60]) {
    if (gap > most) break;
    const line = Math.round(y(gap)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(gutter, line);
    ctx.lineTo(gutter + width, line);
    ctx.stroke();
    if (gap > 0) ctx.fillText(`${gap} s`, gutter - 9, line);
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(gutter, 0, width, height);
  ctx.clip();
  ctx.translate(gutter, 0);
  ctx.lineJoin = "round";
  const stroke = (points: readonly number[]): void => {
    ctx.beginPath();
    points.forEach((gap, lap) => ctx.lineTo(pixelAt(lap * LAP), y(gap)));
    ctx.stroke();
  };
  for (const { id } of DRIVERS) {
    if (id === selected) continue;
    ctx.strokeStyle = colorOf(id, scheme);
    ctx.globalAlpha = selected ? 0.5 : 0.9;
    ctx.lineWidth = 1.4;
    stroke(lines.get(id) ?? []);
  }
  if (selected) {
    ctx.strokeStyle = colorOf(selected, scheme);
    if (race !== committed) {
      // Where the driver was before the drag, to compare with.
      ctx.globalAlpha = 0.6;
      ctx.lineWidth = 1.4;
      ctx.setLineDash([3, 4]);
      stroke(gaps(committed, selected));
      ctx.setLineDash([]);
    }
    const line = lines.get(selected) ?? [];
    ctx.globalAlpha = dark ? 0.24 : 0.16;
    ctx.lineWidth = 8;
    stroke(line);
    ctx.globalAlpha = 1;
    ctx.lineWidth = 2.4;
    stroke(line);
    // A ring wherever the driver passes someone on the road, or is passed.
    ctx.lineWidth = 1.6;
    for (const { by, of, lap } of race.passes) {
      if (by !== selected && of !== selected) continue;
      ctx.beginPath();
      ctx.arc(pixelAt((lap + 1) * LAP), y(line[lap + 1] ?? 0), 3.4, 0, Math.PI * 2);
      ctx.fillStyle = by === selected ? colorOf(selected, scheme) : dark ? "#0f1011" : "#ffffff";
      ctx.fill();
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
  const x = Math.round(pixelAt(tick)) + 0.5;
  ctx.strokeStyle = dark ? "#c1f354" : "#c2410c";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, 0);
  ctx.lineTo(x, height);
  ctx.stroke();
  ctx.restore();
}

/** How much a set of tyres has lost, lap by lap, drawn as what is worn off the clip. */
function drawWear(
  { ctx, pixelAt }: OverlayRenderContext,
  clip: Clip,
  box: { readonly y: number; readonly height: number },
  color: string,
): void {
  const compound = compoundOf(clip);
  const laps = Math.round(clip.duration / LAP);
  const foot = box.y + box.height - 1;
  const at = (age: number): number => pixelAt(clip.start + age * LAP);
  ctx.beginPath();
  ctx.moveTo(at(0) + 1, foot);
  // Three seconds a lap fill the clip: by then the tyre is gone.
  for (let age = 0; age <= laps; age += 0.5)
    ctx.lineTo(
      Math.min(at(age), at(laps) - 1),
      foot - Math.min(1, wearOf(compound, age) / 3) * (box.height - 3),
    );
  ctx.lineTo(at(laps) - 1, foot);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.34;
  ctx.fill();
  ctx.globalAlpha = 1;
}

// --------------------------------------------------------------------- screen

function Desk({ session }: { session: RaceSession }): ReactElement {
  const { editor, transport, raceOf } = session;
  usePauseWhenHidden(transport);
  const scheme = useSiteScheme();
  const snapshot = useEditorSelector(editor, (state) => state.snapshot);
  const selectedId = useEditorSelector(editor, (state) => state.selection.at(-1) ?? null);
  // The clips a drag holds, where it would leave them.
  const [dragged, setDragged] = useState<readonly Clip[]>(NONE);
  const race = raceOf(snapshot, dragged);
  const committed = raceOf(snapshot, NONE);
  const playing = usePlaying(transport);
  const [speed, setSpeed] = useState<number>(1);
  // The timeline shows the whole race, until someone zooms it.
  const [fitted, setFitted] = useState(10);
  const { view, attach, zoom, zoomBy, viewportEvents } = useTimelineView(fitted);
  const scale = useRef({ zoom, fitted });
  scale.current = { zoom, fitted };

  const selected = snapshot.clips.find(({ id }) => id === selectedId) ?? null;
  const stint = selected?.kind === "stint" ? selected : null;
  const driver = stint?.trackId ?? null;
  const safetyCar = snapshot.clips.some(({ id }) => id === SAFETY_CAR);

  // --------------------------------------------- what is drawn outside React

  const sky = useRef<HTMLCanvasElement>(null);
  const chart = useRef<HTMLCanvasElement>(null);
  const circuit = useRef<Circuit | null>(null);
  // The view reports a drag right before it paints it, so the painters read it from a ref.
  const held = useRef<readonly Clip[]>(NONE);
  const look = useRef({ scheme, driver });
  look.current = { scheme, driver };
  const surface = useRef(0);

  const paintCircuit = useCallback(() => {
    const canvas = sky.current;
    if (!canvas) return false;
    circuit.current ??= createCircuit(canvas);
    const now = editor.getSnapshot();
    const distance = lapOf(transport.snapshot().presentedTick);
    const { neutral } = planOf(now.clips, held.current);
    return circuit.current.draw(
      {
        race: raceOf(now, held.current),
        distance,
        neutral: neutral.some(({ from, to }) => from <= distance && distance < to),
        selected: look.current.driver,
      },
      performance.now(),
    );
  }, [editor, transport, raceOf]);

  const renderOverlay = useMemo<OverlayRenderer>(
    () => (context) => {
      const { ctx, width, height, snapshot: shown, pixelAt, boxOf } = context;
      surface.current = width;
      const now = raceOf(shown, held.current);
      const tick = transport.snapshot().presentedTick;
      const colors = tyreColors(scheme);
      const dark = scheme === "dark";
      const clips = shown.clips.map(
        (clip) => held.current.find(({ id }) => id === clip.id) ?? clip,
      );
      // The safety car's laps, down through every driver.
      for (const clip of clips) {
        if (clip.id !== SAFETY_CAR) continue;
        const [from, to] = [pixelAt(clip.start), pixelAt(clip.start + clip.duration)];
        ctx.fillStyle = dark ? "rgba(255, 171, 31, 0.09)" : "rgba(214, 122, 0, 0.09)";
        ctx.fillRect(from, 0, to - from, height);
        ctx.fillStyle = dark ? "rgba(255, 171, 31, 0.6)" : "rgba(180, 96, 0, 0.6)";
        ctx.fillRect(from, 0, 1, height);
        ctx.fillRect(to - 1, 0, 1, height);
      }
      for (const clip of clips) {
        const box = boxOf(clip.id);
        if (box && clip.kind === "stint")
          drawWear(context, clip, box, colors[compoundOf(clip)].stripe);
      }
      // Each car where it is in its own race: behind the playhead by its gap to the leader.
      const time = timeAt(now, lapOf(tick));
      for (const { id } of DRIVERS) {
        const first = shown.clips.find(({ trackId }) => trackId === id);
        const box = first && boxOf(first.id);
        if (!box) continue;
        const x = pixelAt(whereabouts(now, id, time, PROFILE).distance * LAP);
        // Low on the clip, clear of its name.
        const y = box.y + box.height - 9;
        ctx.fillStyle = colorOf(id, scheme);
        ctx.globalAlpha = 0.28;
        ctx.beginPath();
        ctx.arc(x, y, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(x, y, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = dark ? "#0f1011" : "#ffffff";
        ctx.stroke();
      }
      // The lap a dragged stop has come to.
      const [one, other] = held.current.toSorted((a, b) => a.start - b.start);
      const box = one && boxOf(one.id);
      if (one && other && box) {
        const label = `Lap ${lapLabel(other.start)}`;
        ctx.font = '600 11px "Inter", system-ui, sans-serif';
        const wide = ctx.measureText(label).width + 14;
        const x = Math.max(2, Math.min(width - wide - 2, pixelAt(other.start) - wide / 2));
        const y = box.y > 26 ? box.y - 21 : box.y + box.height + 3;
        ctx.fillStyle = dark ? "#f7f8f8" : "#1b1c20";
        ctx.beginPath();
        ctx.roundRect(x, y, wide, 18, 5);
        ctx.fill();
        ctx.fillStyle = dark ? "#08090a" : "#ffffff";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(label, x + wide / 2, y + 9.5);
      }
      if (chart.current)
        drawGaps(chart.current, context, {
          race: now,
          committed: raceOf(shown, NONE),
          selected: driver,
          scheme,
          tick,
        });
    },
    [raceOf, transport, scheme, driver],
  );

  usePlayhead(transport, () => {
    paintCircuit();
    view?.repaint("overlay");
  });
  // A race that changed moves the cars: they glide to where it puts them.
  useEffect(() => {
    let frame = 0;
    const step = () => {
      if (paintCircuit()) frame = requestAnimationFrame(step);
    };
    step();
    return () => cancelAnimationFrame(frame);
  }, [paintCircuit, race, driver, view]);
  useEffect(() => {
    const canvas = sky.current;
    if (!canvas) return;
    const watch = new ResizeObserver(() => {
      paintCircuit();
      view?.repaint("overlay");
    });
    watch.observe(canvas);
    return () => watch.disconnect();
  }, [paintCircuit, view]);

  // The whole race fits the width there is.
  useEffect(() => {
    const canvas = chart.current;
    if (!canvas || !view) return;
    const fit = () => {
      if (scale.current.zoom !== scale.current.fitted || surface.current <= 0) return;
      const next = surface.current / (LAPS * LAP_SECONDS);
      setFitted(next);
      view.setViewport({ startTick: 0, pixelsPerSecond: next });
    };
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(canvas);
    return () => watch.disconnect();
  }, [view]);

  // ------------------------------------------------------------- the timeline

  const clipStyle = useMemo<ClipStyleFn>(() => {
    const colors = tyreColors(scheme);
    return (clip) => {
      if (clip.kind !== "stint")
        return { ...HUES[scheme].orange, label: "Safety car", caption: null };
      const compound = compoundOf(clip);
      return {
        ...colors[compound],
        label: TYRE_NAMES[compound],
        caption: `${Math.round(clip.duration / LAP)} laps`,
      };
    };
  }, [scheme]);
  const renderTrackHeader = useMemo<TrackHeaderRenderer>(
    () =>
      ({ id, name }) => {
        const head = document.createElement("span");
        head.className = "race-head";
        head.textContent = name ?? id;
        if (id !== CONTROL) head.style.setProperty("--driver", colorOf(id, scheme));
        return head;
      },
    [scheme],
  );
  const events = useMemo<TimelineEvents>(
    () => ({
      ...viewportEvents,
      onEditPreview(preview) {
        held.current = preview?.result.ok ? preview.result.placements : NONE;
        setDragged(held.current);
      },
    }),
    [viewportEvents],
  );
  const theme = useMemo(
    () => ({ scheme, ...DEMO_FONTS, grid: scheme === "dark" ? "#ffffff0a" : "#0000000a" }),
    [scheme],
  );
  // Stops fall between laps, however far the timeline is zoomed.
  const snap = useMemo(
    () => ({
      gridTicks: LAP,
      tolerancePx: Math.max(5, (zoom * LAP_SECONDS) / 2),
      neighbors: false,
      playhead: false,
      markers: false,
    }),
    [zoom],
  );
  const frame = useRef<HTMLDivElement>(null);
  useStintPointer(frame, view, editor);

  // -------------------------------------------------------------------- edits

  // What the last edit did to a driver's race, for the status line and screen readers.
  const [news, setNews] = useState("");
  const told = useRef(committed);
  useEffect(() => {
    if (told.current === committed) return;
    setNews(outcome(told.current, committed, look.current.driver));
    told.current = committed;
  }, [committed]);

  const selectDriver = (driverId: string) => {
    const clip = stintAt(editor.getSnapshot().clips, driverId, transport.snapshot().presentedTick);
    if (clip) editor.session.select([clip.id]);
  };
  const split = () => {
    if (driver) addStop(editor, driver, transport.snapshot().presentedTick);
  };
  const drop = () => {
    if (stint) removeStop(editor, stint);
    else if (selected?.id === SAFETY_CAR)
      toggleSafetyCar(editor, transport.snapshot().presentedTick);
  };
  const best = () => {
    if (!driver) return;
    if (!planBest(editor, driver))
      setNews(`${NAMES[driver]} is already on the best stops against this field.`);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.altKey) return;
    const key = event.key.toLowerCase();
    if (event.ctrlKey || event.metaKey) {
      if (key !== "z" && key !== "y") return;
      event.preventDefault();
      if (key === "y" || event.shiftKey) editor.history.redo();
      else editor.history.undo();
      return;
    }
    const onButton = event.target instanceof HTMLButtonElement;
    const onRuler = event.target instanceof HTMLCanvasElement;
    const compound = COMPOUNDS[Number(event.key) - 1];
    if (key === " " && !onButton) {
      if (playing) transport.pause();
      else transport.play();
    } else if ((key === "arrowleft" || key === "arrowright") && stint && !onRuler)
      moveStop(editor, stint, key === "arrowleft" ? -1 : 1);
    else if (compound && stint) fitTyres(editor, stint, compound);
    else if (event.code === "KeyS") split();
    else if (key === "delete" || key === "backspace") drop();
    else return;
    event.preventDefault();
  };

  const stops = stint ? stopOf(snapshot.clips, stint) !== null : false;
  return (
    <div className="ex-app race" data-demo-ready="race" onKeyDown={onKeyDown}>
      <header className="ex-topbar">
        <span className="ex-brand">
          <i aria-hidden="true" />
          Pitwall
        </span>
        <span className="ex-project">
          Harbour Night Race <em>{LAPS} laps</em>
        </span>
        <span className="ex-spacer" />
        <HistoryButtons editor={editor} />
      </header>

      <div className="race-body">
        <div className="race-circuit">
          <canvas ref={sky} role="img" aria-label="The cars on the circuit" />
        </div>
        <Tower
          race={race}
          committed={committed}
          transport={transport}
          scheme={scheme}
          selected={driver}
          onSelect={selectDriver}
        />
      </div>

      <div className="ex-toolbar race-tools">
        <PlayButton transport={transport} />
        <span className="ex-lcd race-lcd">
          <span className="ex-time">
            Lap <Readout transport={transport} format={currentLap} className="race-lap" />
          </span>
          <Clock transport={transport} race={race} />
        </span>
        <span className="ex-seg" role="group" aria-label="Playback speed">
          {SPEEDS.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={speed === value}
              onClick={() => {
                transport.setRate(value);
                setSpeed(value);
              }}
            >
              {value === 0.5 ? "½×" : `${value}×`}
            </button>
          ))}
        </span>
        <button
          type="button"
          className="ex-btn race-neutral"
          aria-pressed={safetyCar}
          data-race-safety
          title={safetyCar ? "Call the safety car off" : "Send the safety car out at the playhead"}
          onClick={() => toggleSafetyCar(editor, transport.snapshot().presentedTick)}
        >
          Safety car
        </button>
        <span className="ex-spacer" />
        <span className="ex-seg race-tyres" role="group" aria-label="Tyres of the selected stint">
          {COMPOUNDS.map((compound, index) => (
            <button
              key={compound}
              type="button"
              data-tyre={compound}
              title={`${TYRE_NAMES[compound]} (${index + 1})`}
              disabled={!stint}
              aria-pressed={stint !== null && compoundOf(stint) === compound}
              onClick={() => stint && fitTyres(editor, stint, compound)}
            >
              <i aria-hidden="true" />
              {TYRE_NAMES[compound]}
            </button>
          ))}
        </span>
        <button
          type="button"
          className="ex-tool ex-tool-text"
          title="Stop at the playhead too (S)"
          disabled={!stint}
          data-race-add
          onClick={split}
        >
          <Icon name="split" /> Add stop
        </button>
        <button
          type="button"
          className="ex-tool ex-tool-text"
          title="Take this stop out (Delete)"
          disabled={!stops}
          data-race-remove
          onClick={drop}
        >
          <Icon name="trash" /> Remove
        </button>
        <button
          type="button"
          className="ex-btn"
          title="Find the best stops for this driver against everyone else's"
          disabled={!stint}
          data-race-best
          onClick={best}
        >
          <Icon name="spark" size={12} /> Best stops
        </button>
        <ZoomButtons zoom={zoom} base={fitted} onZoom={zoomBy} />
      </div>

      <canvas
        ref={chart}
        className="race-gaps"
        role="img"
        aria-label="Gap to the leader, lap by lap"
      />
      <div ref={frame}>
        <Timeline
          className="ex-timeline race-timeline"
          editor={editor}
          transport={transport}
          pixelsPerSecond={fitted}
          snap={snap}
          chrome={CHROME}
          labels={LABELS}
          layout={LAYOUT}
          theme={theme}
          edgeMode="roll"
          shortcuts={false}
          followPlayhead
          formatTime={lapLabel}
          gridSpacing={gridSpacing}
          clipStyle={clipStyle}
          renderTrackHeader={renderTrackHeader}
          renderOverlay={renderOverlay}
          events={events}
          ref={attach}
        />
      </div>

      <footer className="ex-statusbar">
        <span role="status" data-race-news>
          {news || "Drag a stop, the cut between two sets of tyres, and the race is run again."}
        </span>
        <span className="ex-spacer" />
        <span className="race-keys">
          <kbd>←</kbd> <kbd>→</kbd> move stop <kbd>1</kbd>–<kbd>3</kbd> tyres <kbd>S</kbd> add stop
        </span>
      </footer>
    </div>
  );
}

/** The race time at the playhead, which a change of plan moves too. */
function Clock({ transport, race }: { transport: ClockTransport; race: Race }): ReactElement {
  const element = useRef<HTMLElement>(null);
  const show = (tick: Tick) => {
    if (element.current) element.current.textContent = raceClock(race, tick);
  };
  usePlayhead(transport, show);
  useEffect(() => show(transport.snapshot().presentedTick));
  return <i ref={element} />;
}

/** One sentence on what an edit did to a driver, or to the winner when no driver was edited. */
function outcome(before: Race, after: Race, driverId: string | null): string {
  if (driverId === null) {
    const [was, is] = [before.order[0] ?? "", after.order[0] ?? ""];
    return was === is ? `${NAMES[is]} still wins.` : `${NAMES[is]} wins instead of ${NAMES[was]}.`;
  }
  const [from, to] = [before.order.indexOf(driverId) + 1, after.order.indexOf(driverId) + 1];
  // The gap that counts: to the winner, or the winner's own to whoever is next.
  const rival = after.order[to === 1 ? 1 : 0] ?? "";
  const end = (id: string) => after.laps[id]?.at(-1)?.end ?? 0;
  const gap = `${Math.abs(end(driverId) - end(rival)).toFixed(1)} s`;
  const place = from === to ? `still finishes P${to}` : `finishes P${to} instead of P${from}`;
  return `${NAMES[driverId]} ${place}, ${gap} ${to === 1 ? "ahead of" : "behind"} ${NAMES[rival]}.`;
}

/**
 * A stint has no place of its own to be dragged to, and the race's start and finish are not stops.
 * So a press there only selects, and the cursor offers a drag only where there is one: at a stop,
 * and on the safety car.
 */
function useStintPointer(
  frame: { readonly current: HTMLDivElement | null },
  view: TimelineView | null,
  editor: Editor,
): void {
  useEffect(() => {
    const box = frame.current;
    const surface = box?.querySelector<HTMLElement>(".lt-surface");
    if (!box || !surface || !view) return;
    /** The stint under a pointer that is not over one of its stops. */
    const stintUnder = (event: PointerEvent): string | null => {
      const { left, top } = surface.getBoundingClientRect();
      const hit = view.hitTest({ x: event.clientX - left, y: event.clientY - top });
      const clip = editor.getSnapshot().clips.find(({ id }) => id === hit?.clipId);
      if (!hit || clip?.kind !== "stint") return null;
      const stop =
        (hit.edge === "left" && clip.start > 0) ||
        (hit.edge === "right" && clip.start + clip.duration < RACE);
      return stop ? null : clip.id;
    };
    // Chromium rings the first thing a script focuses, even under a pointer. The ring is for keys.
    const quiet = () => {
      box.dataset["pointer"] = "";
    };
    const ring = () => {
      delete box.dataset["pointer"];
    };
    const press = (event: PointerEvent) => {
      if (event.button !== 0 || !surface.contains(nodeOf(event.target))) return;
      const id = stintUnder(event);
      // A finger may be about to pan, which the view tells from a tap.
      if (id === null || event.pointerType === "touch") return;
      event.stopPropagation();
      event.preventDefault();
      surface.focus({ preventScroll: true, focusVisible: false });
      editor.session.select([id]);
    };
    const hover = (event: PointerEvent) => {
      if (event.buttons === 0 && stintUnder(event) !== null) surface.style.cursor = "pointer";
    };
    box.addEventListener("pointerdown", quiet, { capture: true });
    box.addEventListener("keydown", ring, { capture: true });
    box.addEventListener("pointerdown", press, { capture: true });
    box.addEventListener("pointermove", hover);
    return () => {
      box.removeEventListener("pointerdown", quiet, { capture: true });
      box.removeEventListener("keydown", ring, { capture: true });
      box.removeEventListener("pointerdown", press, { capture: true });
      box.removeEventListener("pointermove", hover);
    };
  }, [frame, view, editor]);
}

const nodeOf = (target: EventTarget | null): Node | null =>
  target instanceof Node ? target : null;

export default function RaceStrategy(): ReactElement | null {
  const [session, setSession] = useState<RaceSession | null>(null);
  useEffect(() => {
    const created = createRaceSession();
    setSession(created);
    return () => created.dispose();
  }, []);
  return session && <Desk session={session} />;
}
