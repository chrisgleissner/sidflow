import { describe, expect, test } from "bun:test";
import { classifyRows, mergeFeatures, planCorpus, type FeatureRow } from "../../../scripts/extend-corpus.js";

const row = (sid_path: string, song_index: number, rms: number): FeatureRow => ({
  sid_path,
  song_index,
  features: { rms, energy: rms * rms, bpm: 100 + rms, featureSetVersion: "1.5.0", featureVariant: "essentia" } as FeatureRow["features"],
});

describe("extend-corpus", () => {
  const from = new Map([["A/kept.sid", "1"], ["A/fixed.sid", "2"], ["A/old-name.sid", "3"], ["A/gone.sid", "4"]]);
  const to = new Map([["A/kept.sid", "1"], ["A/fixed.sid", "5"], ["B/new-name.sid", "3"], ["B/new.sid", "6"]]);
  const base = [row("A/kept.sid", 1, 0.1), row("A/kept.sid", 2, 0.2), row("A/fixed.sid", 1, 0.3), row("A/old-name.sid", 1, 0.4), row("A/gone.sid", 1, 0.5)];

  test("analyses new and changed files only", () => {
    expect(planCorpus(from, to)).toEqual({
      analyse: ["A/fixed.sid", "B/new.sid"],
      moved: { "B/new-name.sid": "A/old-name.sid" },
      kept: ["A/kept.sid"],
    });
  });

  test("keeps the features of unchanged files and takes the new ones of changed files", () => {
    const rows = mergeFeatures(base, [row("A/fixed.sid", 1, 0.6), row("B/new.sid", 1, 0.7)], planCorpus(from, to));
    expect(rows.map(({ sid_path, song_index, features }) => [sid_path, song_index, features.rms])).toEqual([
      ["A/kept.sid", 1, 0.1], ["A/kept.sid", 2, 0.2], ["B/new-name.sid", 1, 0.4], ["A/fixed.sid", 1, 0.6], ["B/new.sid", 1, 0.7],
    ]);
  });

  test("fails when a file has no features", () => {
    expect(() => mergeFeatures(base, [row("A/fixed.sid", 1, 0.6)], planCorpus(from, to))).toThrow("No features for B/new.sid");
  });

  test("derives ratings and vectors from the whole corpus", () => {
    const records = classifyRows(base, { sid: "sidlite", render: "wasm" }, "2026-12-26T00:00:00.000Z");
    expect(records).toHaveLength(base.length);
    expect(records[0]).toMatchObject({ sid_path: "A/kept.sid", song_index: 1, sid_engine: "sidlite", render_engine: "wasm", source: "auto" });
    expect(new Set(records.map(({ vector }) => vector.length))).toEqual(new Set([58]));
    expect(records[4]!.ratings.e).toBeGreaterThanOrEqual(records[0]!.ratings.e);
  });
});
