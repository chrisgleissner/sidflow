/** ROM grades of the SID version 5 files, which the pinned native renderers cannot read.
 *
 *   bun scripts/rom-dependency-list/compare-v5.ts <C64Music> <ROM directory> <rows.jsonl>
 *
 * Renders each subtune in the WebAssembly engine without ROMs, with KERNAL and BASIC, and with all three ROMs. Identical samples over the
 * whole horizon are grade 255 by definition. Any difference ends the run with an error, because this script measures no severity. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadLibsidplayfp } from "libsidplayfp-wasm";
import { buildInventory } from "../rom-grade/inventory.js";

const [root, romDirectory, output] = process.argv.slice(2);
if (!root || !romDirectory || !output) throw new Error("usage: compare-v5.ts <C64Music> <ROM directory> <rows.jsonl>");
const rom = (name: string): Uint8Array => new Uint8Array(readFileSync(path.join(romDirectory, name)));
const [kernal, basic, chargen] = [rom("kernal.901227-03.bin"), rom("basic.901226-01.bin"), rom("characters.901225-01.bin")];
const version = JSON.parse(readFileSync(new URL("../../node_modules/libsidplayfp-wasm/package.json", import.meta.url), "utf8")).version as string;
const engineName = `libsidplayfp-wasm ${version}`;
const methodologyId = createHash("sha256").update(readFileSync(import.meta.path)).update(engineName).digest("hex");

const tunes = (await buildInventory(root)).tunes.filter(tune => tune.version === 5);
const rows: string[] = [];
for (const tune of tunes) {
  const file = new Uint8Array(readFileSync(path.join(root, tune.path)));
  for (const { song, seconds } of tune.songsList) {
    for (const engine of ["sidlite", "residfp"] as const) {
      const module = await loadLibsidplayfp({ engine });
      const digest = (roms: [Uint8Array | null, Uint8Array | null, Uint8Array | null]): string => {
        const context = new module.SidPlayerContext();
        try {
          if (!context.configure(48_000, true) || !context.setSystemROMs(...roms) || !context.loadSidBuffer(file)) throw new Error(`${tune.path}: ${context.getLastError()}`);
          context.selectSong(song);
          const hash = createHash("sha256");
          let audible = false;
          for (let rendered = 0; rendered < seconds * 96_000;) {
            const chunk = context.render(100_000);
            if (!chunk?.length) throw new Error(`${tune.path}#${song}: no samples after ${rendered}`);
            hash.update(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
            audible ||= chunk.some(sample => Math.abs(sample) > 100);
            rendered += chunk.length;
          }
          if (!audible) throw new Error(`${tune.path}#${song} is silent`);
          return hash.digest("hex");
        } finally {
          context.delete();
        }
      };
      const reference = digest([kernal, basic, chargen]);
      if (digest([null, null, null]) !== reference || digest([kernal, basic, null]) !== reference) throw new Error(`${tune.path}#${song} plays differently in ${engine} without all ROMs`);
    }
    rows.push(JSON.stringify({ record: "grade", md5: tune.md5, song, methodologyId, engine: engineName, grades: { sidliteNone: 255, sidliteKernalBasic: 255, residfpNone: 255, residfpKernalBasic: 255 } }));
    console.error(`${tune.path}#${song}: identical over ${seconds} s`);
  }
}
writeFileSync(output, `${rows.join("\n")}\n`);
