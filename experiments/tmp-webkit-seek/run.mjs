// node run.mjs <engine> <playerModule> [pairs]
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
const here = new URL(".", import.meta.url).pathname,
  R = new URL("../../", import.meta.url).pathname,
  req = createRequire(R + "package.json");
const pw = req("playwright");
const { build } = await import("file://" + R + "node_modules/vite/dist/node/index.js");
const [engine = "chromium", variant = "after", pairs = "40"] = process.argv.slice(2);
const player = here + "player-" + variant + ".ts";
if (!existsSync(here + "f.mp4")) {
  const px = await import(R + "examples/live/fixture-pixels.mjs");
  const { FRAME_RATE, WIDTH, HEIGHT, BITS } = px;
  const CELL = WIDTH / BITS;
  const bits = Array.from(
    { length: BITS },
    (_, b) =>
      `drawbox=x=${b * CELL}:y=${HEIGHT / 2}:w=${CELL}:h=${HEIGHT / 2}:color=white:t=fill:enable=gte(mod(floor(n/${2 ** b})\\,2)\\,1)`,
  );
  const v = [`color=c=black:s=${WIDTH}x${HEIGHT}:r=${FRAME_RATE}`, ...bits].join(",");
  const r = spawnSync("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    v,
    "-f",
    "lavfi",
    "-i",
    "aevalsrc='if(lt(mod(t,1),0.1),0.5*sin(2*PI*1000*t),0)':s=48000:c=mono",
    "-t",
    "16",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-tune",
    "zerolatency",
    "-profile:v",
    "baseline",
    "-pix_fmt",
    "yuv420p",
    "-g",
    "30",
    "-keyint_min",
    "30",
    "-sc_threshold",
    "0",
    "-bf",
    "0",
    "-c:a",
    "aac",
    "-b:a",
    "96k",
    "-f",
    "mp4",
    "-movflags",
    "cmaf+separate_moof+delay_moov+skip_trailer",
    "-frag_duration",
    "1000",
    here + "f.mp4",
  ]);
  if (r.status) throw Error(String(r.stderr));
}
// split: one init per track (ftyp+moov with only that trak/trex), one file per second and track
const f = readFileSync(here + "f.mp4");
const boxes = (b, o = 0, e = b.length) => {
  const out = [];
  while (o < e) {
    const n = b.readUInt32BE(o);
    out.push({ t: b.toString("latin1", o + 4, o + 8), o, n, b: b.subarray(o, o + n) });
    o += n;
  }
  return out;
};
const mk = (t, p) => {
  const d = Buffer.concat(p),
    h = Buffer.alloc(8);
  h.writeUInt32BE(d.length + 8);
  h.write(t, 4, "latin1");
  return Buffer.concat([h, d]);
};
const top = boxes(f),
  ftyp = top.find((b) => b.t === "ftyp").b,
  moov = top.find((b) => b.t === "moov").b;
const kids = boxes(moov, 8),
  files = {},
  tracks = {},
  entries = [];
let seq = 0;
const ids = { video: 1, audio: 2 },
  scale = {};
for (const [name, id] of Object.entries(ids)) {
  const trak = kids.filter((k) => k.t === "trak")[id - 1].b;
  const mdia = boxes(trak, 8).find((b) => b.t === "mdia").b;
  const mdhd = boxes(mdia, 8).find((b) => b.t === "mdhd").b;
  scale[name] = mdhd.readUInt32BE(mdhd[8] ? 28 : 20);
  const mvex = boxes(kids.find((k) => k.t === "mvex").b, 8)
    .filter((b) => b.t !== "trex" || b.b.readUInt32BE(12) === id)
    .map((b) => b.b);
  files[name + "/init"] = Buffer.concat([
    ftyp,
    mk("moov", [kids.find((k) => k.t === "mvhd").b, trak, mk("mvex", mvex)]),
  ]);
}
const avcC = files["video/init"].indexOf("avcC");
const codec = "avc1." + files["video/init"].subarray(avcC + 5, avcC + 8).toString("hex");
tracks.video = { kind: "video", codec, timescale: scale.video, init: "video/init" };
tracks.audio = { kind: "audio", codec: "mp4a.40.2", timescale: scale.audio, init: "audio/init" };
const groups = {};
for (let i = 0; i < top.length; i++) {
  if (top[i].t !== "moof") continue;
  const traf = boxes(top[i].b, 8).find((b) => b.t === "traf").b;
  const tb = boxes(traf, 8);
  const id = tb.find((b) => b.t === "tfhd").b.readUInt32BE(12),
    td = tb.find((b) => b.t === "tfdt").b;
  const dt = td[8] ? Number(td.readBigUInt64BE(12)) : td.readUInt32BE(12);
  const name = id === 1 ? "video" : "audio",
    g = Math.floor(dt / scale[name] + 1e-6),
    k = name + "/" + g;
  (groups[k] ??= { name, g, dt, p: [] }).p.push(top[i].b, top[i + 1].b);
}
const list = Object.values(groups).sort((a, b) => a.dt / scale[a.name] - b.dt / scale[b.name]);
for (const x of list) {
  const next = list.find((y) => y.name === x.name && y.g === x.g + 1);
  const us = (n) => Math.round((n * 1e6) / scale[x.name]);
  const end = next ? us(next.dt) : us(x.dt) + 1e6;
  if (x.g >= 15) continue;
  const key = `${x.name}/${x.g}`;
  files[key] = Buffer.concat(x.p);
  entries.push({
    seq: seq++,
    track: x.name,
    kind: x.name,
    group: x.g,
    decodeTime: x.dt,
    timescale: scale[x.name],
    timestamp: us(x.dt),
    duration: end - us(x.dt),
    keyframe: true,
    key,
    size: files[key].length,
  });
}
const manifest = { version: 1, broadcast: "x", origin: 0, started: 0, tracks };
writeFileSync(
  here + "page-" + variant + ".ts",
  `
import {createRecordingPlayer,pastSource} from ${JSON.stringify(player)};
import {createRecordingIndex} from "@lumen-timeline/live"; import {createVideoTransport} from "@lumen-timeline/media"; import {createEditor} from "@lumen-timeline/core";
import {readFrameNumber} from ${JSON.stringify(R + "examples/live/fixture-pixels.mjs")};
const log=[];const t0=performance.now();const L=(s)=>log.push((performance.now()-t0).toFixed(0)+" "+s);
const add=MediaSource.prototype.addSourceBuffer;MediaSource.prototype.addSourceBuffer=function(t){const b=add.call(this,t);const k=t.slice(0,5);b.addEventListener("updateend",()=>L("end "+k));return b};
const get=(u,o)=>fetch(u,o).then(async r=>{const b=await r.arrayBuffer();L("got "+new URL(u).pathname);return new Response(b)});
(window as any).go=async(pairs)=>{
 const video=document.querySelector("video");for(const t of["seeking","seeked"])video.addEventListener(t,()=>L(t+" "+video.currentTime.toFixed(3)));
 const index=createRecordingIndex(${JSON.stringify(manifest)});index.add(${JSON.stringify(entries)} as any);
 const p=createRecordingPlayer({video,index,url:k=>new URL("/m/"+k,location.href),fetch:get as any});await p.ready;
 const editor=createEditor({project:{schemaVersion:3,tracks:[],clips:[]} as any});
 const tr=createVideoTransport({video,frameRate:30,context:new AudioContext(),editor,catalog:{version:1,streams:{}},resolveBuffer:()=>null} as any);const past=pastSource(tr as any,p);
 const c=document.createElement("canvas");c.width=640;c.height=128;const x=c.getContext("2d",{willReadFrequently:true});const read=()=>{x.drawImage(video,0,0,640,128);return readFrameNumber(x.getImageData(0,0,640,128).data,640,128)};
 let s=7;const rnd=()=>(s=s*48271%2147483647)/2147483647;const bad=[];
 let shown=-1,through=0,stale=0,never=0;const lates=[];
 for(let i=0;i<pairs*2;i++){const at=i%2?rnd()*3.5+.1:12+rnd()*1.8;log.length=0;const tick=Math.floor(at*282240000),want=Math.floor(at*30+1e-9);
  const frames=[];const watch=(_,m)=>{frames.push(Math.abs(m.mediaTime-at)<.05?want:Math.floor(m.mediaTime*30+.01));L("rvfc "+m.mediaTime.toFixed(3));id=video.requestVideoFrameCallback(watch)};let id=video.requestVideoFrameCallback(watch);
  await past.seek(tick);const s0=performance.now();L("arrived");
  while(!frames.includes(want)&&performance.now()-s0<1500)await new Promise(d=>setTimeout(d,4));
  const late=performance.now()-s0;if(!frames.includes(want))never++;lates.push(late);if(late>300)stale++;
  await new Promise(d=>setTimeout(d,100));const frame=read();const odd=frames.filter(f=>f!==want&&Math.abs(f-shown)>1);
  if(odd.length)through++;if(odd.length||frame!==want)bad.push({i,want,prev:shown,frame,odd,late:late|0,log:log.slice()});
  shown=want;video.cancelVideoFrameCallback(id)}
 lates.sort((a,b)=>a-b);
 return{through,stale,never,wrong:bad.filter(x=>x.frame!==x.want).length,p50:lates[lates.length>>1]|0,max:lates.at(-1)|0,bad,diag:p.diagnostics()}}`,
);
await build({
  configFile: false,
  root: here,
  logLevel: "error",
  resolve: {
    alias: {
      "@lumen-timeline/live": R + "packages/live/src/index.ts",
      "@lumen-timeline/media": R + "packages/media/src/index.ts",
      "@lumen-timeline/core": R + "packages/core/src/index.ts",
    },
  },
  build: {
    outDir: here + "out-" + variant,
    minify: false,
    target: "es2024",
    lib: { entry: here + "page-" + variant + ".ts", formats: ["es"], fileName: () => "page.js" },
  },
});
const srv = createServer(async (q, s) => {
  const p = q.url;
  if (p.startsWith("/m/")) {
    await new Promise((r) => setTimeout(r, Math.random() * 25));
    s.end(files[p.slice(3)]);
  } else if (p === "/page.js") {
    s.setHeader("content-type", "text/javascript");
    s.end(readFileSync(here + "out-" + variant + "/page.js"));
  } else {
    s.setHeader("content-type", "text/html");
    s.end(
      "<video muted playsinline width=640 height=128></video><script type=module src=/page.js></script>",
    );
  }
}).listen(0, "127.0.0.1");
await new Promise((r) => srv.on("listening", r));
const b = await pw[engine].launch(
  engine === "chromium"
    ? {
        ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
        args: ["--autoplay-policy=no-user-gesture-required"],
      }
    : {},
);
try {
  const page = await b.newPage();
  page.on("pageerror", (e) => console.log("ERR", e.message));
  page.on("console", (m) => m.type() === "error" && console.log("C", m.text()));
  await page.goto(`http://127.0.0.1:${srv.address().port}/`);
  await page.waitForFunction(() => window.go);
  const out = await page.evaluate((n) => window.go(n), +pairs);
  const { bad, diag, ...sum } = out;
  console.log(
    engine,
    variant,
    process.env.LOAD ? "load" : "idle",
    pairs * 2,
    JSON.stringify(sum),
    diag.error,
  );
  for (const x of bad.slice(0, 4)) console.log(JSON.stringify(x));
} finally {
  await b.close();
  srv.close();
}
