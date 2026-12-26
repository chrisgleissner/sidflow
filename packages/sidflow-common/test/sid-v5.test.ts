import { describe, expect, it } from "bun:test";
import { checkSidHeader, declaredSidChipBases, sidChipCount } from "../src/sid-header-conformance.js";
import { parseSidFileFromBuffer, sidMetadataToJson } from "../src/sid-parser.js";
import { headerFixesSidModels } from "../../../scripts/rom-audit/methodology.js";
import { sidInfo } from "../../../scripts/rom-grade/sid-info.js";

interface Options { config?: number; start?: number; flags?: number; texts?: string[]; songs?: number; tail?: number[] }

/** A version 5 PSID at $1000 with four bytes of code; `texts` follow each other in the 96 bytes for texts. */
function makeV5({ config = 0, start = 0, flags = 0x14, texts = ["Name", "Author", "2026"], songs = 1, tail = [] }: Options = {}): Buffer {
  const header = Buffer.alloc(0x7c);
  header.write("PSID", 0, "ascii");
  for (const [offset, value] of [[4, 5], [6, 0x7c], [8, 0x1000], [0x0a, 0x1000], [0x0c, 0x1003], [0x0e, songs], [0x10, 1], [0x76, flags]] as const) {
    header.writeUInt16BE(value, offset);
  }
  header.write(texts.join("\0"), 0x16, "latin1");
  header[0x7a] = config;
  header[0x7b] = start;
  return Buffer.concat([header, Buffer.from([0x60, 0xea, 0xea, 0x60, ...tail])]);
}

const addressesOf = (options: Options): number[] => declaredSidChipBases(checkSidHeader(makeV5(options)).fields!);

describe("SID file version 5", () => {
  it("places the SIDs as the address configuration says", () => {
    expect(addressesOf({})).toEqual([0xd400]);
    expect(addressesOf({ config: 0x44 })).toEqual([0xd400, 0xd420, 0xd480, 0xd4a0]);
    expect(addressesOf({ config: 0x64 })).toEqual([0xd400, 0xd500, 0xde00, 0xdf00]);
    expect(addressesOf({ config: 0x33, start: 0xe0 })).toEqual([0xd400, 0xde00, 0xdf00]);
    // An invalid start address counts as none.
    expect(addressesOf({ config: 0x33, start: 0x43 })).toEqual([0xd400, 0xd500, 0xd600]);
    expect(addressesOf({ config: 0x0f }).length).toBe(15);
  });

  it("reads texts that are longer than 32 characters, and the fixed fields of older versions", () => {
    const long = "A title that is longer than thirty-two characters";
    const packed = parseSidFileFromBuffer(makeV5({ texts: [long, "Author", "2026"], config: 0x44 }));
    expect([packed.title, packed.author, packed.released]).toEqual([long, "Author", "2026"]);
    expect(packed.sidAddresses).toEqual(["$D400", "$D420", "$D480", "$D4A0"]);
    expect(sidMetadataToJson(packed).sidAddresses).toEqual(packed.sidAddresses);
    expect([packed.sidModel1, packed.sidModel2, packed.secondSIDAddress]).toEqual(["MOS6581", undefined, undefined]);
    const fixed = parseSidFileFromBuffer(makeV5({ texts: ["Name".padEnd(32, "\0") + "\0".padEnd(31, "\0"), "2026"] }));
    expect([fixed.title, fixed.author, fixed.released]).toEqual(["Name", "", "2026"]);
  });

  it("keeps the song length table out of the C64 data and names the FM chip", () => {
    const fields = checkSidHeader(makeV5({ flags: 0x0c14, songs: 2, tail: [0, 1, 0, 0, 0, 2, 0, 0] })).fields!;
    expect([fields.c64DataLength, fields.fmChip]).toEqual([4, true]);
    expect(checkSidHeader(makeV5({ flags: 0x0414, songs: 2 })).findings.map(({ rule }) => rule)).toContain("no-c64-data");
  });

  it("counts every SID in the ROM tools and takes the one model for all of them", () => {
    const bytes = makeV5({ config: 0x4a, flags: 0x24 });
    expect(sidChipCount(checkSidHeader(bytes).fields!)).toBe(10);
    expect(sidInfo(bytes)).toMatchObject({ kind: "multiSID", chips: 10, model: "8580", version: 5 });
    expect(headerFixesSidModels(checkSidHeader(bytes).fields)).toBe(true);
    expect(headerFixesSidModels(checkSidHeader(makeV5({ config: 0x4a, flags: 0x04 })).fields)).toBe(false);
  });
});
