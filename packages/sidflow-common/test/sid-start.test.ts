import { describe, expect, test } from "bun:test";
import { loadLibsidplayfp } from "libsidplayfp-wasm";
import { withReachableStart } from "../src/sid-start.js";

/** A PSID file with a load address of its own in the header. */
function psid(load: number, start: number, code: number[], size: number): Uint8Array {
  const file = new Uint8Array(0x7c + size);
  file.set(new TextEncoder().encode("PSID"));
  file.set([0, 2, 0, 0x7c, load >> 8, load & 0xff, start >> 8, start & 0xff], 4);
  file.set(code, 0x7c + start - load);
  return file;
}

describe("withReachableStart", () => {
  test("adds a jump when the start code runs on into $A000", () => {
    const sid = psid(0x9fff, 0x9fff, [0xaa, 0x4c, 0x16, 0xa9], 0x167c);
    const cured = withReachableStart(sid);
    expect([...cured.subarray(10, 12)]).toEqual([0xb6, 0x7b]);
    expect([...cured.subarray(-3)]).toEqual([0x4c, 0xff, 0x9f]);
    expect(cured.subarray(12, -3)).toEqual(sid.subarray(12));
  });

  test("treats a jump whose operand crosses $A000 the same way", () => {
    expect(withReachableStart(psid(0x9ffe, 0x9ffe, [0x4c, 0x00, 0xb0], 0x1000)).length).toBe(0x7c + 0x1003);
  });

  test("returns every other file as it is", () => {
    const leavesBefore = psid(0x9ffa, 0x9ffa, [0xa9, 0x00, 0x4c, 0x00, 0xb0], 0x1000);
    const startsAbove = psid(0xa000, 0xa000, [0xaa], 0x1000);
    const endsBelow = psid(0x9000, 0x9000, [0xaa], 0x1000);
    const reachesIo = psid(0x9fff, 0x9fff, [0xaa], 0x3000);
    const rsid = psid(0x9fff, 0x9fff, [0xaa], 0x1000);
    rsid[0] = 0x52;
    for (const sid of [leavesBefore, startsAbove, endsBelow, reachesIo, rsid, new Uint8Array(10)]) {
      expect(withReachableStart(sid)).toBe(sid);
    }
  });

  test("makes the engine play such a tune", async () => {
    const poke = (value: number, register: number) => [0xa9, value, 0x8d, register, 0xd4];
    // Volume, sustain, pitch, and a triangle wave with the gate on. The play address $A01E holds RTS.
    const code = [0xaa, ...poke(15, 24), ...poke(0xf0, 6), ...poke(0x20, 1), ...poke(0x11, 4)];
    const sid = psid(0x9fff, 0x9fff, code, 0x40);
    sid.fill(0x60, 0x7c + code.length);
    sid.set([0xa0, 0x1e, 0, 1, 0, 1], 12);
    const module = await loadLibsidplayfp({ engine: "sidlite" });
    const range = (file: Uint8Array): number => {
      const context = new module.SidPlayerContext();
      try {
        context.configure(48_000, false);
        expect(context.loadSidBuffer(file)).toBe(true);
        context.render(500_000);
        const samples = context.render(500_000) ?? new Int16Array(1);
        return Math.max(...samples) - Math.min(...samples);
      } finally {
        context.delete();
      }
    };
    expect(range(sid)).toBeLessThan(500);
    expect(range(withReachableStart(sid))).toBeGreaterThan(2000);
  });
});
