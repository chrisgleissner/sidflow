import { sampleOrdinals, type WeightedVectors } from "../neighbour-graph/full-export.js";
import { groupOf } from "./metrics.js";

export interface CoverTrack {
  sidPath: string;
  songIndex: number;
  startSong: number;
  author: string;
}

type CheckResult =
  | { status: "pass" | "fail"; value: number | null; limit: number; comparisons: number }
  | { status: "not run" };

function normaliseLabel(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
}

const EDITED_TUNE = /\b(?:edit(?:s|ed)?|re[- ]?mix(?:es|ed)?|conversions?|converted)\b/i;

function readCoverLabels(entry: string, track: CoverTrack): string[] {
  const labels: string[] = [];
  let song = track.startSong;
  let block: string[] = [];
  const collect = (): void => {
    if (song !== track.songIndex || EDITED_TUNE.test(block.join(" "))) {
      return;
    }
    const pattern = /^\s*TITLE:\s*(.+)\n\s*ARTIST:\s*(.+)$/gm;
    for (const [, title, artist] of block.join("\n").matchAll(pattern)) {
      const name = normaliseLabel(title!.replace(/\s*\([^)]*\d+:\d+[^)]*\)\s*$/, ""));
      const originalArtist = normaliseLabel(artist!);
      if (name && originalArtist) {
        labels.push(JSON.stringify([name, originalArtist]));
      }
    }
  };

  for (const line of entry.split("\n")) {
    const subtune = /^\s*\(#(\d+)\)\s*$/.exec(line);
    if (subtune) {
      collect();
      song = Number(subtune[1]);
      block = [];
    } else {
      block.push(line);
    }
  }
  collect();
  return labels;
}

function composerFolder(sidPath: string): string | null {
  const group = groupOf(sidPath);
  return group?.startsWith("MUSICIANS/") ? group : null;
}

export function coverPairs(tracks: CoverTrack[], stil: ReadonlyMap<string, string>): Array<[number, number]> {
  const groups = new Map<string, number[]>();
  const folders = tracks.map(({ sidPath }) => composerFolder(sidPath));
  const authors = tracks.map(({ author }) => normaliseLabel(author));
  tracks.forEach((track, ordinal) => {
    const entry = stil.get(track.sidPath);
    if (!entry || !folders[ordinal] || !authors[ordinal]
      || EDITED_TUNE.test(track.sidPath.replaceAll("_", " "))) {
      return;
    }
    for (const label of new Set(readCoverLabels(entry, track))) {
      const members = groups.get(label) ?? [];
      members.push(ordinal);
      groups.set(label, members);
    }
  });

  const matches = new Map<number, Set<number>>();
  for (const members of groups.values()) {
    for (const seed of members) {
      const targets = matches.get(seed) ?? new Set<number>();
      for (const target of members) {
        if (folders[seed] !== folders[target] && authors[seed] !== authors[target]) {
          targets.add(target);
        }
      }
      matches.set(seed, targets);
    }
  }
  return [...matches].flatMap(([seed, targets]) => [...targets].map((target): [number, number] => [seed, target]));
}

export function coverAuc(
  tracks: CoverTrack[],
  { values, dimensions }: WeightedVectors,
  pairs: Array<[number, number]>,
  baseline: number,
): CheckResult {
  const randomTracks = sampleOrdinals(tracks.length, 1024, 20_261_226);
  const coversBySeed = new Map<number, Set<number>>();
  for (const [seed, cover] of pairs) {
    const covers = coversBySeed.get(seed) ?? new Set<number>();
    covers.add(cover);
    coversBySeed.set(seed, covers);
  }

  const score = (seed: number, target: number): number => {
    let dot = 0;
    for (let dimension = 0; dimension < dimensions; dimension += 1) {
      dot += values[seed * dimensions + dimension]! * values[target * dimensions + dimension]!;
    }
    return dot;
  };

  let wins = 0;
  let comparisons = 0;
  for (const [seed, covers] of coversBySeed) {
    const scores = [...covers].map((cover) => score(seed, cover));
    for (const target of randomTracks) {
      if (covers.has(target) || tracks[seed]!.sidPath === tracks[target]!.sidPath) {
        continue;
      }
      const randomScore = score(seed, target);
      for (const coverScore of scores) {
        comparisons += 1;
        wins += coverScore > randomScore ? 1 : coverScore === randomScore ? 0.5 : 0;
      }
    }
  }
  const value = comparisons > 0 ? wins / comparisons : null;
  return { status: value !== null && value >= baseline ? "pass" : "fail", value, limit: baseline, comparisons };
}

export function sameToolShare(
  sidPaths: string[],
  targets: Int32Array,
  slotsPerSeed: number,
  seeds: Int32Array,
  k: number,
  limit: number,
  tools?: ReadonlyMap<string, string>,
): CheckResult {
  if (!tools) {
    return { status: "not run" };
  }

  const folders = sidPaths.map(composerFolder);
  const toolNames = sidPaths.map((sidPath) => normaliseLabel(tools.get(sidPath) ?? ""));
  let same = 0;
  let comparisons = 0;
  for (const seed of seeds) {
    const seedTool = toolNames[seed];
    if (!seedTool || !folders[seed]) {
      continue;
    }
    const seen = new Set([sidPaths[seed]]);
    for (let slot = 0; slot < slotsPerSeed && seen.size <= k; slot += 1) {
      const target = targets[seed * slotsPerSeed + slot]!;
      if (target < 0 || seen.has(sidPaths[target])) {
        continue;
      }
      seen.add(sidPaths[target]);
      const targetTool = toolNames[target];
      if (targetTool && folders[target] && folders[target] !== folders[seed]) {
        comparisons += 1;
        if (targetTool === seedTool) {
          same += 1;
        }
      }
    }
  }
  const value = comparisons > 0 ? same / comparisons : null;
  return { status: value !== null && value <= limit ? "pass" : "fail", value, limit, comparisons };
}
