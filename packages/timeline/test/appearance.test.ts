import assert from "node:assert/strict";
import test from "node:test";
import {
  gainText,
  inkOn,
  mixHex,
  nameRow,
  resolveChrome,
  resolveTheme,
  resolveUiLabels,
  rgba,
  sameTheme,
  takeLanesHeight,
} from "@lumen-timeline/timeline/internal";

test("the dark scheme is the default, and the light scheme swaps every built-in color", () => {
  const dark = resolveTheme();
  assert.equal(dark.scheme, "dark");
  assert.deepEqual(resolveTheme({ scheme: "dark" }), dark);
  const light = resolveTheme({ scheme: "light" });
  assert.equal(light.scheme, "light");
  assert.equal(sameTheme(dark, light), false);
  assert.equal(sameTheme(light, resolveTheme({ scheme: "light" })), true);
  // Deep clips with bright waveforms on dark; pale clips with vivid ones on light.
  assert.deepEqual(
    [dark.rowEvenHex, dark.selectionStroke, dark.palette[0]?.fillHex, dark.palette[0]?.textHex],
    ["#0f1011", "#f7f8f8", "#023932", "#d3f3ed"],
  );
  assert.deepEqual(
    [light.rowEvenHex, light.selectionStroke, light.palette[0]?.fillHex, light.palette[0]?.textHex],
    ["#ffffff", "#1b1c20", "#dbf7f2", "#044840"],
  );
  assert.equal(dark.palette.length, 3);
  assert.equal(light.locked.fillHex, "#eef0f4");
  // Grid lines are off until a theme asks for them.
  assert.equal(dark.grid >>> 24, 0);
  assert.equal(resolveTheme({ grid: "#334455" }).grid, rgba("#334455"));
});

test("single theme fields override the scheme, and palette entries fill in what they leave out", () => {
  const theme = resolveTheme({
    scheme: "light",
    rowEven: "#101010",
    selectionStroke: "#ff0000",
    palette: [{ fill: "#102030", stripe: "#a0b0c0" }],
    locked: { fill: "#eeeeee", stripe: "#777777", text: "#123456" },
  });
  assert.equal(theme.rowEvenHex, "#101010");
  assert.equal(theme.rowOddHex, "#ffffff");
  // The handles and the ghost outline follow the selection color.
  assert.deepEqual([theme.handleFill, theme.ghostStroke], ["#ff0000", "#ff0000"]);
  const [entry] = theme.palette;
  assert.ok(entry);
  // No waveform: the accent at 40%. No text: an ink that reads on the fill.
  assert.equal(entry.waveform, rgba("#a0b0c0", 0x66));
  assert.equal(entry.textHex, "#f4f6f7");
  // The clip's edge is its body moved toward the accent.
  assert.equal(entry.edge, rgba(mixHex("#102030", "#a0b0c0", 0.38)));
  assert.equal(theme.locked.textHex, "#123456");
  assert.equal(sameTheme(theme, resolveTheme({ scheme: "light" })), false);
  // A translucent body has no edge, which would show through it.
  const [glass] = resolveTheme({ palette: [{ fill: "#10203040", stripe: "#a0b0c0" }] }).palette;
  assert.equal(glass?.edge, undefined);
  // Over see-through lanes the hairlines are see-through too, not solid black.
  const clear = resolveTheme({ scheme: "light", rowEven: "#00000000", rowOdd: "#00000000" });
  for (const line of [clear.rule, clear.drawer, clear.drawerLine]) assert.ok(line >>> 24 < 20);
  // An empty palette keeps the scheme's.
  assert.equal(resolveTheme({ palette: [] }).palette.length, 3);
});

// WCAG 2 contrast between two `#rrggbb` colors.
function contrast(a: string, b: string): number {
  const luminance = (hex: string): number => {
    const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((at) => {
      const c = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const [low = 0, high = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

test("both schemes keep names, waveforms and ruler text readable", () => {
  for (const scheme of ["dark", "light"] as const) {
    const theme = resolveTheme({ scheme });
    assert.ok(contrast(theme.rulerText, theme.rowEvenHex) >= 4.5, scheme + " ruler text");
    assert.ok(contrast(theme.selectionStroke, theme.rowEvenHex) >= 3, scheme + " selection");
    for (const entry of [...theme.palette, theme.locked]) {
      const where = scheme + " " + entry.fillHex;
      assert.ok(contrast(entry.textHex, entry.fillHex) >= 7, where + " name");
      assert.ok(contrast(entry.waveformHex, entry.fillHex) >= 3, where + " waveform");
    }
  }
});

test("inks and mixes", () => {
  assert.equal(inkOn("#ffffff"), "#0c0e11");
  assert.equal(inkOn("#f9a870"), "#0c0e11");
  assert.equal(inkOn("#123456"), "#f4f6f7");
  assert.equal(inkOn("not a color"), "#f4f6f7");
  assert.equal(mixHex("#000000", "#ffffff", 0.5), "#808080");
  assert.equal(mixHex("#204060", "#ffffff", 0), "#204060");
  assert.equal(mixHex("nope", "#ffffff", 0.5), "nope");
});

test("the new chrome is on by default, and off in the minimal and bare presets", () => {
  const keys = ["history", "snapToggle", "clipToolbar", "takeLanes", "trackControls"] as const;
  const on = resolveChrome();
  const minimal = resolveChrome("minimal");
  const bare = resolveChrome(false);
  for (const key of keys) {
    assert.equal(on[key], true, key);
    assert.equal(minimal[key], false, key);
    assert.equal(bare[key], false, key);
  }
  assert.equal(resolveChrome({ takeLanes: false }).takeLanes, false);
  assert.equal(resolveChrome({ takeLanes: false }).clipToolbar, true);
});

test("the new labels have English defaults", () => {
  const labels = resolveUiLabels({ takeLanes: "Versions" });
  assert.deepEqual(
    [
      labels.snap,
      labels.split,
      labels.takeLanes,
      labels.mute,
      labels.solo,
      labels.locked,
      labels.audition,
    ],
    ["Snap", "Split", "Versions", "Mute", "Solo", "Locked", "Audition"],
  );
});

test("a gain reads in decibels", () => {
  assert.equal(gainText(undefined), "0.0 dB");
  assert.equal(gainText(1), "0.0 dB");
  assert.equal(gainText(0.5), "−6.0 dB");
  assert.equal(gainText(2), "6.0 dB");
  assert.equal(gainText(0.999999), "0.0 dB");
  assert.equal(gainText(0), "−∞ dB");
});

test("row metrics: take lanes add 26 px each, and short clips lose the name row", () => {
  assert.deepEqual([takeLanesHeight(0), takeLanesHeight(1), takeLanesHeight(3)], [0, 28, 80]);
  assert.deepEqual([nameRow(44), nameRow(40), nameRow(31), nameRow(29)], [17, 17, 16, 0]);
});
