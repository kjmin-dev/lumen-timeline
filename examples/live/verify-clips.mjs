// Step L4's gate in docs/plans/live-timeline.md: a range marked on the timeline is cut into a clip
// at keyframes while the broadcast goes on.
// - The timeline draws the in point where the cut will fall, the keyframe at or before it.
// - The clip's first frame is that keyframe's, read from the clip's pixels with ffmpeg.
// - Its length is the sum of its fragments, and its audio starts within one audio frame of its
//   picture, read with ffprobe.
// - The clip lands on the timeline's clip track where it was cut.
// Usage: node examples/live/verify-clips.mjs [chromium|firefox|webkit] [--no-build]
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPages } from "./build.mjs";
import { HEIGHT, readFrameNumber, WIDTH } from "./fixture-pixels.mjs";
import { startStack } from "./stack.mjs";
import { engineOf, finish, hz, launch, openLive, portOf } from "./trace.mjs";

const engine = engineOf(process.argv);
if (!process.argv.includes("--no-build")) await buildPages();
const stack = await startStack({ port: portOf(engine, 4510) });
const browser = await launch(engine);
const scratch = mkdtempSync(join(tmpdir(), "lumen-clips-"));
try {
  const { page, errors } = await openLive(browser, stack, { seconds: 10 });
  const l = (fn, arg) => page.evaluate(fn, arg);
  const n0 = await l(() => {
    const { transport, frameOnCanvas } = window.lumenLive;
    return frameOnCanvas() - Math.round((transport.snapshot().presentedTick * 30) / 282_240_000);
  });
  const cases = [
    [3.4, 5.2],
    [1.0, 2.5],
    [6.9, 7.05],
  ];
  for (const [from, to] of cases) {
    // Mark the range from the timeline's playhead, as the buttons do.
    const marked = await l(
      async ([from, to]) => {
        const { transport, markIn, markOut, cutTick, view, index } = window.lumenLive;
        transport.pause();
        await transport.seek(Math.round(from * 282_240_000));
        markIn();
        await transport.seek(Math.round(to * 282_240_000));
        markOut();
        const cut = cutTick();
        // The overlay draws the cut where it will fall.
        view.setViewport({ startTick: 0, pixelsPerSecond: 80 });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const overlay = document.querySelector(".lt-selection");
        const dpr = overlay.width / overlay.clientWidth;
        const x = Math.floor((cut / 282_240_000) * 80 * dpr);
        const row = overlay
          .getContext("2d")
          .getImageData(Math.max(0, x - 2), Math.round(10 * dpr), 5, 1).data;
        // The line's colour among the few pixels around it, over whatever else is drawn there.
        let pixel = [0, 0, 0, 0];
        for (let i = 0; i < row.length; i += 4)
          if (row[i] > 200 && row[i + 1] > 150 && row[i + 2] < 120 && row[i + 3] > 200)
            pixel = [row[i], row[i + 1], row[i + 2], row[i + 3]];
        const video = index.fragments(index.videoTrack);
        return { cut, pixel, keyframes: video.filter((f) => f.keyframe).length };
      },
      [from, to],
    );
    const expectedCut = Math.floor(from) * hz;
    assert.equal(
      marked.cut,
      expectedCut,
      `the cut for ${from} s falls on the keyframe at ${Math.floor(from)} s`,
    );
    assert.ok(
      marked.pixel[0] > 200 && marked.pixel[1] > 150 && marked.pixel[2] < 120,
      `the cut is drawn: ${marked.pixel}`,
    );

    const clip = await l(() => window.lumenLive.exportClip());
    // Read from a file, so ffprobe counts every frame rather than estimating from a pipe.
    const file = join(scratch, clip.id + ".mp4");
    writeFileSync(file, Buffer.from(await (await fetch(clip.url)).arrayBuffer()));
    const probe = spawnSync("ffprobe", [
      "-v",
      "error",
      "-count_frames",
      "-show_entries",
      "stream=codec_type,start_time,duration,nb_read_frames",
      "-of",
      "json",
      file,
    ]);
    assert.equal(probe.status, 0, String(probe.stderr));
    const streams = JSON.parse(String(probe.stdout)).streams;
    const video = streams.find((stream) => stream.codec_type === "video");
    const audio = streams.find((stream) => stream.codec_type === "audio");
    const first = spawnSync(
      "ffmpeg",
      ["-v", "error", "-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"],
      { maxBuffer: 1 << 24 },
    );
    assert.equal(first.status, 0, String(first.stderr));
    const frame = readFrameNumber(first.stdout, WIDTH, HEIGHT);
    // The sum of the fragments the clip holds, from the index.
    const sum = await l((seqs) => {
      const { index } = window.lumenLive;
      return index
        .fragments(index.videoTrack)
        .filter((fragment) => seqs.includes(fragment.seq))
        .reduce((total, fragment) => total + fragment.duration, 0);
    }, clip.fragments);
    const onTimeline = await l(
      (id) => window.lumenLive.editor.getSnapshot().clips.find((c) => c.id === "clip-" + id),
      clip.id,
    );
    console.log(
      `${engine}: ${from}–${to} s cut at ${(clip.startTick / hz).toFixed(3)} s for ` +
        `${(clip.duration / 1e6).toFixed(3)} s (${clip.fragments.length} fragments); first frame ${frame}, ` +
        `expected ${n0 + Math.round((clip.startTick * 30) / hz)}; video ${video.duration} s from ${video.start_time}, ` +
        `audio from ${audio.start_time} s`,
    );
    assert.equal(clip.startTick, marked.cut, "the clip starts where the timeline drew the cut");
    assert.equal(
      frame,
      n0 + Math.round((clip.startTick * 30) / hz),
      "its first frame is that keyframe's",
    );
    assert.equal(clip.duration, sum, "its length is the sum of its fragments");
    assert.ok(Math.abs(Number(video.duration) - sum / 1e6) < 1 / 30, "the video lasts that long");
    assert.equal(
      Number(video.nb_read_frames),
      Math.round((sum * 30) / 1e6),
      "and holds every frame",
    );
    assert.equal(Number(video.start_time), 0);
    assert.ok(
      Number(audio.start_time) >= 0 && Number(audio.start_time) < 1024 / 48000,
      "audio within one AAC frame",
    );
    assert.ok(clip.endTick >= to * hz, "the clip covers the out point");
    assert.deepEqual(
      [onTimeline?.trackId, onTimeline?.start, onTimeline?.duration],
      ["clips", clip.startTick, clip.endTick - clip.startTick],
      "the clip lands on the timeline where it was cut",
    );
  }
  assert.deepEqual(errors, []);
  console.log("verify-clips: ok");
} finally {
  await finish({
    browser: () => browser.close(),
    stack: () => stack.stop(),
    scratch: () => rmSync(scratch, { recursive: true, force: true }),
  });
}
