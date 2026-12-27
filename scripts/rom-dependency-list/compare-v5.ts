/** ROM grades of the files that the pinned native renderers cannot play: SID version 5, and tunes that need `withReachableStart`.
 *
 *   bun scripts/rom-dependency-list/compare-v5.ts <C64Music> <ROM directory> <rows.jsonl> [<index>/<count>]
 *
 * Plays each subtune in the WebAssembly engine without ROMs, with KERNAL and BASIC, and with all three ROMs, and grades the SID register
 * writes with the rules of scripts/rom-grade: 255 for the same writes in the same cycles, 254 for the same writes at most 2 ms apart. Any
 * other difference ends the run with an error, because this script measures no severity. Writes to the FM chip are not recorded. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withReachableStart } from "@sidflow/common";
import { loadLibsidplayfp } from "libsidplayfp-wasm";
import { buildInventory, type InventoryTune } from "../rom-grade/inventory.js";
import { clockHzOf, computeTraceFeatures, toleranceCycles, traceFromFlat, traceGrade, type Trace } from "../rom-grade/trace-core.js";

const [root, romDirectory, output] = process.argv.slice(2);
if (!root || !romDirectory || !output) throw new Error("usage: compare-v5.ts <C64Music> <ROM directory> <rows.jsonl>");
const rom = (name: string): Uint8Array => new Uint8Array(readFileSync(path.join(romDirectory, name)));
const [kernal, basic, chargen] = [rom("kernal.901227-03.bin"), rom("basic.901226-01.bin"), rom("characters.901225-01.bin")];
const version = JSON.parse(readFileSync(new URL("../../node_modules/libsidplayfp-wasm/package.json", import.meta.url), "utf8")).version as string;
const engineName = `libsidplayfp-wasm ${version}`;
const methodologyId = createHash("sha256").update(readFileSync(import.meta.path)).update(engineName).digest("hex");

type Roms = [Uint8Array | null, Uint8Array | null, Uint8Array | null];

/** Everything arrives as a parameter: Bun 1.3.1 can run an optimised closure of the tune loop with the file of the tune before. */
function play(module: Awaited<ReturnType<typeof loadLibsidplayfp>>, file: Uint8Array, song: number, seconds: number, roms: Roms): Trace {
  const context = new module.SidPlayerContext();
  try {
    if (!context.configure(48_000, true) || !context.setSystemROMs(...roms) || !context.loadSidBuffer(file)) throw new Error(context.getLastError());
    context.selectSong(song);
    context.setSidWriteTraceEnabled(true);
    const writes: number[] = [];
    let audible = false;
    // The engine plays up to 0.2 % fewer cycles than the samples stand for, and the trace has to reach beyond the horizon.
    for (let rendered = 0; rendered < seconds * 97_000 + 96_000;) {
      const chunk = context.render(100_000);
      if (!chunk?.length) throw new Error(`Song ${song}: no samples after ${rendered}`);
      audible ||= chunk.some(sample => Math.abs(sample) > 100);
      rendered += chunk.length;
      for (const value of context.getAndClearSidWriteTracesPacked()) writes.push(value);
    }
    if (!audible || !writes.length) throw new Error(`Song ${song} is silent`);
    return traceFromFlat(writes, context.getDroppedSidWriteTraceCount() === 0, "");
  } finally {
    context.delete();
  }
}

function grade(tune: InventoryTune, song: number, seconds: number, reference: Trace, variant: Trace): number {
  const clockHz = clockHzOf(tune.clock);
  const measure = (horizonSeconds: number) => computeTraceFeatures(reference, variant, { clockHz, horizonSeconds });
  // The horizon can end within a player call, so that a variant some cycles later has fewer writes. Horizons that end at other points of a frame do not.
  let features = measure(seconds);
  for (const earlier of [0.007, 0.013]) if (features.rule === "trailing-writes") features = measure(seconds - earlier);
  const value = traceGrade(features, toleranceCycles(clockHz));
  if (value === null) throw new Error(`${tune.path}#${song} plays differently without all ROMs: ${features.rule}, drift ${features.maxDriftCycles} cycles`);
  return value;
}

// Optional: every <count>th tune from <index> on, to share the work between processes.
const [index, count] = (process.argv[5] ?? "0/1").split("/").map(Number) as [number, number];
const bytesOf = (tune: InventoryTune): Uint8Array => new Uint8Array(readFileSync(path.join(root, tune.path)));
const needsStart = (tune: InventoryTune): boolean => { const file = bytesOf(tune); return withReachableStart(file) !== file; };
const tunes = (await buildInventory(root)).tunes.filter(tune => tune.version === 5 || needsStart(tune)).filter((_, position) => position % count === index);
const rows: string[] = [];
for (const tune of tunes) {
  const file = withReachableStart(bytesOf(tune));
  for (const { song, seconds } of tune.songsList) {
    const grades: Record<string, number> = {};
    for (const engine of ["sidlite", "residfp"] as const) {
      const module = await loadLibsidplayfp({ engine });
      const reference = play(module, file, song, seconds, [kernal, basic, chargen]);
      grades[`${engine}None`] = grade(tune, song, seconds, reference, play(module, file, song, seconds, [null, null, null]));
      grades[`${engine}KernalBasic`] = grade(tune, song, seconds, reference, play(module, file, song, seconds, [kernal, basic, null]));
    }
    rows.push(JSON.stringify({ record: "grade", md5: tune.md5, song, methodologyId, engine: engineName, grades }));
    console.error(`${tune.path}#${song}: ${JSON.stringify(grades)} over ${seconds} s`);
  }
}
writeFileSync(output, `${rows.join("\n")}\n`);
