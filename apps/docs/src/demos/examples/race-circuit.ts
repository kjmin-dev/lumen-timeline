// The circuit of the strategy example: its shape, how fast a car goes round it, and the night
// scene it is drawn in. Everything is plain Canvas 2D. What does not move is painted once and
// kept, so a frame of playback draws only the cars, their trails and their lights.
import {
  DRIVERS,
  LAPS,
  PIT_EXIT,
  type Race,
  type SpeedProfile,
  timeAt,
  whereabouts,
} from "./race-model.ts";

// ------------------------------------------------------------------ the shape

interface Point {
  readonly x: number;
  readonly y: number;
}

/** Points the track runs through, on the ground: x to the right, y away from the viewer. */
const CORNERS: readonly Point[] = [
  { x: -0.47, y: -0.66 },
  { x: 0.4, y: -0.67 },
  { x: 1.15, y: -0.62 },
  { x: 1.61, y: -0.46 },
  { x: 1.66, y: -0.18 },
  { x: 1.34, y: -0.02 },
  { x: 1.05, y: 0.1 },
  { x: 1.13, y: 0.32 },
  { x: 1.47, y: 0.5 },
  { x: 1.37, y: 0.76 },
  { x: 0.88, y: 0.82 },
  { x: 0.46, y: 0.66 },
  { x: 0.38, y: 0.36 },
  { x: 0.21, y: 0.02 },
  { x: -0.13, y: -0.1 },
  { x: -0.4, y: 0.06 },
  { x: -0.35, y: 0.36 },
  { x: -0.46, y: 0.66 },
  { x: -0.91, y: 0.8 },
  { x: -1.42, y: 0.7 },
  { x: -1.61, y: 0.42 },
  { x: -1.31, y: 0.2 },
  { x: -0.96, y: 0.06 },
  { x: -1.02, y: -0.16 },
  { x: -1.42, y: -0.26 },
  { x: -1.66, y: -0.44 },
  { x: -1.37, y: -0.62 },
];

const SAMPLES = 960;
/** Half the track's width, and how far inside it the pit lane runs. */
const HALF = 0.036;
const LANE = 0.105;

/** A closed curve through `points`, as evenly spaced samples along its length. */
function trace(points: readonly Point[]): readonly Point[] {
  const at = (index: number): Point =>
    points[((index % points.length) + points.length) % points.length] ?? { x: 0, y: 0 };
  const dense: Point[] = [];
  for (let i = 0; i < points.length; i++) {
    const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    for (let k = 0; k < 60; k++) {
      const t = k / 60;
      const blend = (p: number, q: number, r: number, s: number): number =>
        0.5 *
        (2 * q +
          (r - p) * t +
          (2 * p - 5 * q + 4 * r - s) * t * t +
          (3 * q - p - 3 * r + s) * t * t * t);
      dense.push({ x: blend(a.x, b.x, c.x, d.x), y: blend(a.y, b.y, c.y, d.y) });
    }
  }
  const lengths = [0];
  for (let i = 1; i <= dense.length; i++) {
    const [from, to] = [dense[i - 1], dense[i % dense.length]];
    const step = from && to ? Math.hypot(to.x - from.x, to.y - from.y) : 0;
    lengths.push((lengths[i - 1] ?? 0) + step);
  }
  const total = lengths.at(-1) ?? 1;
  const even: Point[] = [];
  let i = 0;
  for (let k = 0; k < SAMPLES; k++) {
    const want = (k / SAMPLES) * total;
    while ((lengths[i + 1] ?? total) < want) i++;
    const [from, to] = [dense[i % dense.length], dense[(i + 1) % dense.length]];
    const start = lengths[i] ?? 0;
    const share = (want - start) / Math.max(1e-9, (lengths[i + 1] ?? total) - start);
    if (from && to)
      even.push({ x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share });
  }
  return even;
}

const LINE = trace(CORNERS);
const sample = (index: number): Point =>
  LINE[((index % SAMPLES) + SAMPLES) % SAMPLES] ?? { x: 0, y: 0 };

/** Which way the track points at a sample, as a unit vector. */
function heading(index: number): Point {
  const [from, to] = [sample(index - 2), sample(index + 2)];
  const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
  return { x: (to.x - from.x) / length, y: (to.y - from.y) / length };
}

/** How sharply the track turns at each sample: to the left above 0. */
const BENDS: readonly number[] = LINE.map((_, i) => {
  const [from, to] = [heading(i - 7), heading(i + 7)];
  return from.x * to.y - from.y * to.x;
});

/** A point beside the track, `side` to the left of the way the cars go. */
function beside(index: number, side: number): Point {
  const { x, y } = sample(index);
  const way = heading(index);
  return { x: x - way.y * side, y: y + way.x * side };
}

const smooth = (t: number): number => {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
};

/** How far to the left of the track the pit lane is, `round` the lap. */
const laneAt = (round: number): number =>
  LANE * smooth(round / 0.018) * smooth((PIT_EXIT - round) / 0.022);

/**
 * How cars spend a lap: slow where it bends, quick where it does not, and no quicker to gain or
 * lose speed than a car is.
 */
export const PROFILE: SpeedProfile = (() => {
  const speed = BENDS.map((bend) => 1 / (0.42 + Math.min(1.5, Math.abs(bend) * 2.4)));
  const limit = (from: number, step: number, gain: number): void => {
    for (let k = 0; k < SAMPLES * 2; k++) {
      const i = (((from + k * step) % SAMPLES) + SAMPLES) % SAMPLES;
      const before = (i - step + SAMPLES) % SAMPLES;
      speed[i] = Math.min(speed[i] ?? 1, (speed[before] ?? 1) + gain);
    }
  };
  limit(0, 1, 0.011);
  limit(SAMPLES - 1, -1, 0.026);
  const clock = [0];
  for (const v of speed) clock.push((clock.at(-1) ?? 0) + 1 / v);
  const total = clock.at(-1) ?? 1;
  const times = clock.map((t) => t / total);
  return {
    distance(time) {
      if (time >= 1) return 1;
      let low = 0;
      let high = SAMPLES;
      while (high - low > 1) {
        const middle = (low + high) >> 1;
        if ((times[middle] ?? 1) <= time) low = middle;
        else high = middle;
      }
      const [from, to] = [times[low] ?? 0, times[high] ?? 1];
      return (low + (Math.max(0, time) - from) / Math.max(1e-9, to - from)) / SAMPLES;
    },
    time(distance) {
      const at = Math.max(0, Math.min(1, distance)) * SAMPLES;
      const i = Math.min(SAMPLES - 1, Math.floor(at));
      const from = times[i] ?? 0;
      return from + ((times[i + 1] ?? 1) - from) * (at - i);
    },
  };
})();

// ------------------------------------------------------------------ the scene

/** The drivers' colors: on the night scene and a dark screen, and on a light one. */
export const COLORS: Readonly<Record<string, { readonly dark: string; readonly light: string }>> = {
  vane: { dark: "#4cc9ff", light: "#0b7fb3" },
  okafor: { dark: "#ff8a3d", light: "#c4520c" },
  lindqvist: { dark: "#b78cff", light: "#7848cf" },
  moreau: { dark: "#ff62a5", light: "#c42a6e" },
  tanaka: { dark: "#35dba8", light: "#0b8562" },
  brandt: { dark: "#ece6d6", light: "#6b675b" },
  silva: { dark: "#7d95ff", light: "#3e56cc" },
  haddad: { dark: "#ffd24a", light: "#8f6a00" },
};

interface Projection {
  readonly width: number;
  readonly height: number;
  readonly ratio: number;
  /** Pixels a unit of ground takes at the front of the scene. */
  readonly scale: number;
  readonly at: (point: Point) => { readonly x: number; readonly y: number; readonly near: number };
}

function projection(width: number, height: number, ratio: number): Projection {
  const scale = Math.min(width / 3.3, height / 1.14);
  const front = height * 0.915;
  return {
    width,
    height,
    ratio,
    scale,
    at({ x, y }) {
      const deep = y + 0.72;
      const near = 1 / (1 + 0.24 * deep);
      return { x: width / 2 + x * scale * near, y: front - deep * scale * 0.58 * near, near };
    },
  };
}

/** Numbers that look random and are the same on every visit. */
function scatter(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

/** A soft round light, painted once per color and drawn at any size. */
const glows = new Map<string, HTMLCanvasElement>();
function glow(color: string): HTMLCanvasElement {
  const known = glows.get(color);
  if (known) return known;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const light = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    light.addColorStop(0, color);
    light.addColorStop(0.25, `${color}88`);
    light.addColorStop(0.6, `${color}1f`);
    light.addColorStop(1, `${color}00`);
    ctx.fillStyle = light;
    ctx.fillRect(0, 0, 64, 64);
  }
  glows.set(color, canvas);
  return canvas;
}

function shine(
  ctx: CanvasRenderingContext2D,
  color: string,
  x: number,
  y: number,
  radius: number,
  alpha: number,
  flat = 1,
): void {
  ctx.globalAlpha = alpha;
  ctx.drawImage(glow(color), x - radius, y - radius * flat, radius * 2, radius * 2 * flat);
}

/** The path of an edge of the track, or of the pit lane, from one sample to another. */
function edge(
  ctx: CanvasRenderingContext2D,
  view: Projection,
  from: number,
  to: number,
  side: (index: number) => number,
): void {
  const step = from < to ? 3 : -3;
  for (let i = from; step > 0 ? i <= to : i >= to; i += step) {
    const { x, y } = view.at(beside(i, side(i)));
    if (i === from) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
}

/** The harbour at night: everything that does not move. */
function paintScene(ctx: CanvasRenderingContext2D, view: Projection): void {
  const { width, height, scale } = view;
  const random = scatter(20261227);
  const horizon = view.at({ x: 0, y: 1.32 }).y;
  const shore = view.at({ x: 0, y: 1.0 }).y;

  const sky = ctx.createLinearGradient(0, 0, 0, horizon);
  sky.addColorStop(0, "#04060d");
  sky.addColorStop(1, "#141b35");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, width, horizon + 1);
  // The city's haze over the water.
  ctx.globalCompositeOperation = "lighter";
  shine(ctx, "#6a4bd0", width * 0.3, horizon, width * 0.42, 0.3, 0.3);
  shine(ctx, "#d06a3c", width * 0.74, horizon, width * 0.36, 0.26, 0.28);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";

  // Water, with the skyline standing in it.
  const water = ctx.createLinearGradient(0, horizon, 0, shore + scale * 0.1);
  water.addColorStop(0, "#111a30");
  water.addColorStop(1, "#080c16");
  ctx.fillStyle = water;
  ctx.fillRect(0, horizon, width, shore - horizon + scale * 0.12);
  const lights = ["#ffd9a0", "#ffc27a", "#cfe4ff", "#9fc6ff", "#ff9f7a"];
  for (let x = -10; x < width + 10;) {
    const wide = 9 + random() * 24;
    const middle = 1 - Math.abs((x + wide / 2) / width - 0.52) * 1.1;
    const tall = (8 + random() * 34 * Math.max(0.25, middle)) * Math.min(1.25, height / 330);
    ctx.fillStyle = random() < 0.5 ? "#0a0f1e" : "#0c1224";
    ctx.fillRect(x, horizon - tall, wide, tall);
    const tint = lights[Math.floor(random() * lights.length)] ?? "#ffd9a0";
    for (let wy = horizon - tall + 3; wy < horizon - 2; wy += 3.4)
      for (let wx = x + 2; wx < x + wide - 2; wx += 3.2) {
        if (random() > 0.42) continue;
        ctx.globalAlpha = 0.25 + random() * 0.6;
        ctx.fillStyle = tint;
        ctx.fillRect(wx, wy, 1.3, 1.5);
      }
    // Its light on the water, broken by the swell.
    ctx.globalCompositeOperation = "lighter";
    for (let k = 0; k < 9; k++) {
      const down = k / 9;
      ctx.globalAlpha = 0.12 * (1 - down) * (0.5 + random());
      ctx.fillStyle = tint;
      const smear = wide * (0.35 + random() * 0.6);
      ctx.fillRect(x + (wide - smear) / 2, horizon + 1 + down * (shore - horizon), smear, 1.1);
    }
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    x += wide + (random() < 0.25 ? 3 + random() * 9 : 0.6);
  }

  // The quay the circuit is laid on.
  const ground = ctx.createLinearGradient(0, shore, 0, height);
  ground.addColorStop(0, "#0a0e18");
  ground.addColorStop(0.35, "#0b0f19");
  ground.addColorStop(1, "#07090f");
  ctx.fillStyle = ground;
  ctx.beginPath();
  ctx.moveTo(0, shore + scale * 0.05);
  ctx.bezierCurveTo(width * 0.25, shore - 4, width * 0.6, shore + 5, width, shore + scale * 0.02);
  ctx.lineTo(width, height);
  ctx.lineTo(0, height);
  ctx.fill();

  // Blocks of the town between the corners, only their lit windows and roofs showing.
  for (let k = 0; k < 420; k++) {
    const spot = { x: (random() * 2 - 1) * 1.7, y: -0.7 + random() * 1.62 };
    let clear = 1;
    for (let i = 0; i < SAMPLES; i += 12) {
      const { x, y } = sample(i);
      clear = Math.min(clear, Math.hypot(x - spot.x, y - spot.y));
    }
    if (clear < 0.13) continue;
    const { x, y, near } = view.at(spot);
    ctx.globalAlpha = 0.14 + random() * 0.4;
    ctx.fillStyle = lights[Math.floor(random() * lights.length)] ?? "#ffd9a0";
    ctx.fillRect(x, y, 1.6 * near, 1.2 * near);
  }
  ctx.globalAlpha = 1;

  // Floodlight spills around the asphalt before the asphalt itself.
  ctx.lineJoin = ctx.lineCap = "round";
  ctx.globalCompositeOperation = "lighter";
  for (let k = 0; k < 14; k++) {
    ctx.beginPath();
    edge(ctx, view, 0, SAMPLES, () => 0);
    ctx.strokeStyle = "rgba(112, 146, 255, 0.016)";
    ctx.lineWidth = scale * (0.1 + k * 0.024);
    ctx.stroke();
  }
  ctx.globalCompositeOperation = "source-over";

  const ribbon = (from: number, to: number, side: (i: number) => number, half: number): void => {
    ctx.beginPath();
    edge(ctx, view, from, to, (i) => side(i) + half);
    for (let i = to; i >= from; i -= 3) {
      const { x, y } = view.at(beside(i, side(i) - half));
      ctx.lineTo(x, y);
    }
    ctx.closePath();
  };
  const laneEnd = Math.ceil(PIT_EXIT * SAMPLES);
  const lane = (i: number): number => laneAt(i / SAMPLES);
  ribbon(0, laneEnd, lane, HALF * 0.62);
  ctx.fillStyle = "#1a2130";
  ctx.fill();
  ribbon(0, SAMPLES, () => 0, HALF);
  ctx.fillStyle = "#2a3246";
  ctx.fill();
  // Rubber on the racing line.
  ctx.beginPath();
  edge(
    ctx,
    view,
    0,
    SAMPLES,
    (i) => Math.max(-0.6, Math.min(0.6, (BENDS[i % SAMPLES] ?? 0) * 2)) * HALF,
  );
  ctx.strokeStyle = "rgba(6, 8, 14, 0.4)";
  ctx.lineWidth = scale * 0.022;
  ctx.stroke();
  for (const side of [HALF, -HALF]) {
    ctx.beginPath();
    edge(ctx, view, 0, SAMPLES, () => side);
    ctx.strokeStyle = "rgba(214, 226, 255, 0.5)";
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  ctx.beginPath();
  edge(ctx, view, 0, laneEnd, (i) => lane(i) + HALF * 0.62);
  ctx.strokeStyle = "rgba(140, 170, 255, 0.4)";
  ctx.lineWidth = 0.9;
  ctx.stroke();

  // Kerbs inside the corners.
  for (let i = 0; i < SAMPLES; i += 5) {
    const bend = BENDS[i] ?? 0;
    if (Math.abs(bend) < 0.3) continue;
    const side = Math.sign(bend) * (HALF + 0.007);
    const [from, to] = [view.at(beside(i, side)), view.at(beside(i + 5, side))];
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.strokeStyle = (i / 5) % 2 ? "#cfd6e6" : "#d23b41";
    ctx.lineWidth = 2 * from.near;
    ctx.lineCap = "butt";
    ctx.stroke();
  }

  // The line, chequered.
  for (let k = 0; k < 6; k++)
    for (let row = 0; row < 2; row++) {
      const side = -HALF + ((k + 0.5) / 6) * HALF * 2;
      const { x, y, near } = view.at(beside(row * 2, side));
      ctx.fillStyle = (k + row) % 2 ? "#f4f6fb" : "#10141f";
      ctx.fillRect(x - 1.4 * near, y - 0.9 * near, 2.8 * near, 1.9 * near);
    }

  // A garage each along the pit lane, lit in the team's color.
  DRIVERS.forEach(({ id }, index) => {
    const color = COLORS[id]?.dark ?? "#ffffff";
    const spot = Math.round((0.03 + (index / DRIVERS.length) * 0.06) * SAMPLES);
    const { x, y, near } = view.at(beside(spot, LANE + 0.052));
    ctx.fillStyle = "#0d121e";
    ctx.fillRect(x - 6 * near, y - 7 * near, 12 * near, 8 * near);
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.85;
    ctx.fillRect(x - 5 * near, y - 2.6 * near, 10 * near, 1.6 * near);
    ctx.globalCompositeOperation = "lighter";
    shine(ctx, color, x, y, 12 * near, 0.34, 0.6);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
  });

  // Floodlights, each over a pool on the asphalt.
  ctx.globalCompositeOperation = "lighter";
  for (let i = 0; i < SAMPLES; i += 32) {
    const side = (i / 32) % 2 ? 1 : -1;
    if (i < laneEnd && side > 0) continue;
    const pool = view.at(beside(i, side * HALF * 0.4));
    shine(ctx, "#fff1d6", pool.x, pool.y, scale * 0.17 * pool.near, 0.3, 0.5);
    const lamp = view.at(beside(i, side * (HALF + 0.055)));
    const top = lamp.y - 9 * lamp.near;
    ctx.globalAlpha = 0.5;
    ctx.strokeStyle = "#39435c";
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.moveTo(lamp.x, lamp.y);
    ctx.lineTo(lamp.x, top);
    ctx.stroke();
    shine(ctx, "#fff4e0", lamp.x, top, 9 * lamp.near, 0.95);
  }
  // The stand opposite the pits: a crowd of phones and flags.
  for (let k = 0; k < 520; k++) {
    const i = -70 + random() * 300;
    const back = HALF + 0.075 + random() * 0.075;
    const { x, y } = view.at(beside(Math.round(i), -back));
    ctx.globalAlpha = 0.1 + random() * 0.42;
    ctx.fillStyle = lights[Math.floor(random() * lights.length)] ?? "#ffd9a0";
    ctx.fillRect(x, y, 1.1, 1.1);
  }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";

  // The corners of the picture fall away.
  const shade = ctx.createRadialGradient(
    width / 2,
    height * 0.56,
    height * 0.5,
    width / 2,
    height * 0.56,
    Math.max(width, height) * 0.72,
  );
  shade.addColorStop(0, "rgba(3, 5, 10, 0)");
  shade.addColorStop(1, "rgba(3, 5, 10, 0.72)");
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, width, height);
}

export interface CircuitState {
  readonly race: Race;
  /** Laps the first car has covered. */
  readonly distance: number;
  /** Whether the safety car leads the field. */
  readonly neutral: boolean;
  /** The driver whose stops are being worked on. */
  readonly selected: string | null;
}

export interface Circuit {
  /** Draws the race. Returns whether cars are still gliding to where a new plan puts them. */
  draw(state: CircuitState, now: number): boolean;
}

/** How long a car takes to glide to its place in a race that changed, in milliseconds. */
const GLIDE = 320;

export function createCircuit(canvas: HTMLCanvasElement): Circuit {
  let view: Projection | null = null;
  let scene: HTMLCanvasElement | null = null;
  // Where each car was drawn against where the race has it, while the difference fades.
  let shown: Race | null = null;
  const places = new Map<string, number>();
  const slips = new Map<string, number>();
  let changed = Number.NEGATIVE_INFINITY;
  const still = window.matchMedia("(prefers-reduced-motion: reduce)");

  function fit(): Projection | null {
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const [width, height] = [canvas.clientWidth, canvas.clientHeight];
    if (width === 0 || height === 0) return null;
    if (view?.width === width && view.height === height && view.ratio === ratio) return view;
    view = projection(width, height, ratio);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    scene = document.createElement("canvas");
    scene.width = canvas.width;
    scene.height = canvas.height;
    const ctx = scene.getContext("2d");
    if (ctx) {
      ctx.scale(ratio, ratio);
      paintScene(ctx, view);
    }
    return view;
  }

  return {
    draw({ race, distance, neutral, selected }, now) {
      const ctx = canvas.getContext("2d");
      const at = fit();
      if (!ctx || !at || !scene) return false;
      const time = timeAt(race, distance);
      if (shown !== race) {
        // A car glides from where it was drawn, unless the change moved it by laps.
        for (const { id } of DRIVERS) {
          const was = places.get(id);
          const slip = was === undefined ? 0 : was - whereabouts(race, id, time, PROFILE).distance;
          slips.set(id, shown && Math.abs(slip) < 1.5 ? slip : 0);
        }
        if (shown && !still.matches) changed = now;
        shown = race;
      }
      const left = Math.max(0, 1 - (now - changed) / GLIDE) ** 3;
      // Four beats a lap: once a second at normal speed, and slow enough at the fastest to watch.
      const lamp = Math.sin(distance * Math.PI * 8);

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      ctx.drawImage(scene, 0, 0);
      ctx.setTransform(at.ratio, 0, 0, at.ratio, 0, 0);
      ctx.lineCap = "round";

      if (neutral) {
        // Amber boards all the way round, beating as they do trackside.
        const beat = 0.55 + 0.45 * lamp;
        ctx.globalCompositeOperation = "lighter";
        for (const side of [HALF, -HALF]) {
          ctx.beginPath();
          edge(ctx, at, 0, SAMPLES, () => side);
          ctx.globalAlpha = 0.24 + 0.3 * beat;
          ctx.strokeStyle = "#ffab1f";
          ctx.lineWidth = 2.4;
          ctx.stroke();
        }
      }

      const cars = DRIVERS.map(({ id, code }, grid) => {
        const laps = race.laps[id] ?? [];
        const true_ = whereabouts(race, id, time, PROFILE).distance;
        const drawn = Math.max(0, true_ + (slips.get(id) ?? 0) * left);
        places.set(id, drawn);
        // On the grid the cars stand behind the line, a row apart.
        const back = grid * 0.0062 * Math.max(0, 1 - drawn * 14);
        const spot = (covered: number) => {
          const lap = Math.min(LAPS - 1, Math.floor(covered));
          const round = covered - Math.floor(covered);
          const stops = covered >= 0 && (laps[lap]?.out ?? 0) > (laps[lap]?.start ?? 0);
          const lane = stops && round < PIT_EXIT ? laneAt(round) : 0;
          // Side by side on the grid, and a little off the line in a fight.
          const side = lane || (grid % 2 ? 1 : -1) * HALF * 0.34;
          return { index: Math.round(covered * SAMPLES), side };
        };
        const covered = drawn - back;
        return { id, code, covered, spot, color: COLORS[id]?.dark ?? "#ffffff" };
      });

      // Trails first, so no car is under another's.
      ctx.globalCompositeOperation = "lighter";
      // Flat ends, or the light doubles where one piece of a trail meets the next.
      ctx.lineCap = "butt";
      const STEPS = 54;
      for (const car of cars) {
        const bright = selected === null || car.id === selected ? 1 : 0.62;
        let from = null;
        for (let k = STEPS; k >= 0; k--) {
          const covered = car.covered - (k / STEPS) * 0.105;
          if (covered < -0.05) continue;
          const { index, side } = car.spot(covered);
          const to = at.at(beside(index, side));
          if (from) {
            const fade = 1 - k / STEPS;
            ctx.beginPath();
            ctx.moveTo(from.x, from.y);
            ctx.lineTo(to.x, to.y);
            ctx.strokeStyle = car.color;
            ctx.globalAlpha = bright * 0.3 * fade;
            ctx.lineWidth = 13 * fade * to.near;
            ctx.stroke();
            ctx.globalAlpha = bright * 0.95 * fade;
            ctx.lineWidth = (0.6 + 3 * fade) * to.near;
            ctx.stroke();
          }
          from = to;
        }
      }

      const drawCar = (index: number, side: number, color: string, big: boolean) => {
        const here = at.at(beside(index, side));
        const ahead = at.at(beside(index + 5, side));
        const angle = Math.atan2(ahead.y - here.y, ahead.x - here.x);
        const size = here.near * Math.max(0.85, Math.min(1.7, at.scale / 175));
        ctx.save();
        ctx.translate(here.x, here.y);
        ctx.globalCompositeOperation = "lighter";
        shine(ctx, color, 0, 0, (big ? 22 : 16) * size, big ? 1 : 0.8, 0.72);
        ctx.rotate(angle);
        // Headlights on the asphalt ahead.
        const beam = ctx.createLinearGradient(3 * size, 0, 30 * size, 0);
        beam.addColorStop(0, "rgba(255, 246, 224, 0.5)");
        beam.addColorStop(1, "rgba(255, 246, 224, 0)");
        ctx.globalAlpha = 1;
        ctx.fillStyle = beam;
        ctx.beginPath();
        ctx.moveTo(3 * size, 0);
        ctx.lineTo(30 * size, -6.5 * size);
        ctx.lineTo(30 * size, 6.5 * size);
        ctx.fill();
        ctx.globalCompositeOperation = "source-over";
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.roundRect(-5 * size, -2.1 * size, 10 * size, 4.2 * size, 2 * size);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(2.6 * size, -1.5 * size, 1.8 * size, 3 * size);
        ctx.fillStyle = "#ff3b3b";
        ctx.fillRect(-5.4 * size, -1.4 * size, 1.3 * size, 2.8 * size);
        ctx.restore();
        return here;
      };
      // The one worked on last, so it is on top.
      const inOrder = cars.toSorted(
        (a, b) => Number(a.id === selected) - Number(b.id === selected) || a.covered - b.covered,
      );
      const spots = inOrder.map((car) => {
        const { index, side } = car.spot(car.covered);
        return { car, here: drawCar(index, side, car.color, car.id === selected) };
      });
      if (neutral) {
        const first = Math.max(...cars.map((car) => car.covered));
        const index = Math.round((first + 0.017) * SAMPLES);
        const here = drawCar(index, 0, "#f4f6fb", false);
        ctx.globalCompositeOperation = "lighter";
        shine(ctx, "#ffab1f", here.x, here.y - 2, 22 * here.near, 0.65 + 0.35 * lamp);
      }

      // Names, wherever there is room for one: the driver worked on, then the race's order.
      ctx.globalCompositeOperation = "source-over";
      ctx.font = '600 10px "Inter", system-ui, sans-serif';
      ctx.textBaseline = "middle";
      const taken: { x: number; y: number }[] = [];
      for (const { car, here } of spots.toReversed()) {
        const box = { x: here.x - 20, y: here.y - 29 };
        const clash = taken.some((t) => Math.abs(t.x - box.x) < 42 && Math.abs(t.y - box.y) < 17);
        if (clash) continue;
        taken.push(box);
        ctx.globalAlpha = 1;
        ctx.fillStyle = car.id === selected ? car.color : "rgba(9, 12, 20, 0.82)";
        ctx.beginPath();
        ctx.roundRect(box.x, box.y, 40, 16, 5);
        ctx.fill();
        if (car.id !== selected) {
          ctx.fillStyle = car.color;
          ctx.beginPath();
          ctx.arc(box.x + 8, box.y + 8, 2.6, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = car.id === selected ? "#07090f" : "#eef1f8";
        ctx.textAlign = "center";
        ctx.fillText(car.code, box.x + (car.id === selected ? 20 : 24), box.y + 8.5);
      }
      ctx.globalAlpha = 1;
      return left > 0;
    },
  };
}
