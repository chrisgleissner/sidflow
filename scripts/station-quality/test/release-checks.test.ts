import { expect, test } from "bun:test";
import { coverPairs, coverAuc, sameToolShare } from "../release-checks.js";

test("cover checks use title, original artist, subtune, composer folder and author", () => {
  const paths = ["A/One", "B/Two", "C/Three", "D/Four", "E/Five", "F/Six"]
    .map((entry) => `MUSICIANS/${entry}/Tune.sid`);
  const tracks = paths.map((sidPath, index) => ({
    sidPath, songIndex: index === 0 ? 2 : 1, startSong: 1,
    author: index === 3 ? " one " : sidPath,
  }));
  tracks[0]!.author = "One";
  const stil = new Map(paths.map((sidPath, index) => [sidPath,
    `${index === 0 ? "(#2)\n" : ""} TITLE: Work (0:45)\n ARTIST: ${index === 2 ? "Other" : "Original"}${index === 4 ? "\n COMMENT: A remix." : ""}`]));
  tracks[5]!.sidPath = "MUSICIANS/A/One/Another.sid";
  stil.set(tracks[5]!.sidPath, stil.get(paths[5]!)!);
  const pairs = coverPairs(tracks.slice(0, 2), stil);
  for (const track of tracks.slice(2)) {
    expect(coverPairs([tracks[0]!, track], stil)).toEqual([]);
  }
  expect(pairs).toEqual([[0, 1], [1, 0]]);
  const vectors = { dimensions: 2, values: Float64Array.of(1, 0, 0, 1, 1, 0, 1, 0, 1, 0, 1, 0) };
  expect(coverAuc(tracks, vectors, pairs, 0.6).status).toBe("fail");
  vectors.values.set([1, 0], 2);
  expect(coverAuc(tracks, vectors, pairs, 0.5).status).toBe("pass");
});

test("same-tool checks fail above the limit and report missing input", () => {
  const sidPaths = ["MUSICIANS/A/One/A.sid", "MUSICIANS/B/Two/B.sid", "MUSICIANS/C/Three/C.sid"];
  const targets = Int32Array.of(1, 2, 0);
  const seeds = Int32Array.of(0);
  const tools = new Map(sidPaths.map((sidPath, index) => [sidPath, index < 2 ? "Editor" : "Other"]));
  expect(sameToolShare(sidPaths, targets, 1, seeds, 1, 0.3, tools).status).toBe("fail");
  expect(sameToolShare(sidPaths, targets, 1, seeds, 1, 1, tools).status).toBe("pass");
  expect(sameToolShare(sidPaths, targets, 1, seeds, 1, 0.3).status).toBe("not run");
});
