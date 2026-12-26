/** Check cover retrieval and tool share for a published similarity export. */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import { decodeTinyNeighbourGraph, parseSidFile } from "../../packages/sidflow-common/src/index.js";
import { parseStil } from "../rom-audit/analysis.js";
import { coverAuc, coverPairs, sameToolShare, type CoverTrack } from "../station-quality/release-checks.js";
import {
  loadFullExportNeighbours,
  loadFullExportTracks,
  loadWeightedVectors,
  readFullExportManifest,
  sampleOrdinals,
} from "./full-export.js";

function parseOptions(argv: string[]) {
  const args = new Map<string, string>();
  const tiny: string[] = [];
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]!;
    const value = argv[index + 1];
    if (!["--sqlite", "--manifest", "--hvsc", "--cover-baseline", "--tools", "--max-tool-share",
      "--tiny", "--k", "--seeds", "--json"].includes(flag) || !value || value.startsWith("--")) {
      throw new Error(`Invalid option: ${flag}`);
    }
    if (flag === "--tiny") {
      tiny.push(value);
    } else {
      args.set(flag, value);
    }
  }
  const sqlite = args.get("--sqlite");
  const manifest = args.get("--manifest");
  const hvsc = args.get("--hvsc");
  const coverBaseline = Number(args.get("--cover-baseline"));
  const maxToolShare = Number(args.get("--max-tool-share") ?? 0.35);
  const k = Number(args.get("--k") ?? 10);
  const seeds = Number(args.get("--seeds") ?? 8000);
  if (!sqlite || !manifest || !hvsc || !(coverBaseline >= 0 && coverBaseline <= 1)) {
    throw new Error("--sqlite, --manifest, --hvsc and --cover-baseline are required. Supply an AUC between 0 and 1.");
  }
  if (!(maxToolShare >= 0 && maxToolShare <= 1) || !Number.isInteger(k) || k < 1 || !Number.isInteger(seeds) || seeds < 0) {
    throw new Error("Supply a tool share between 0 and 1, a positive integer k and a non-negative integer seed count.");
  }
  return { sqlite, manifest, hvsc, coverBaseline, tiny, k, seeds, maxToolShare, tools: args.get("--tools"), json: args.get("--json") };
}

function readTools(filePath: string): Map<string, string> {
  const labels: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  if (!labels || typeof labels !== "object" || Array.isArray(labels)) {
    throw new Error("The tool file must be a JSON object mapping SID paths to tool names.");
  }
  const tools = new Map<string, string>();
  for (const [sidPath, name] of Object.entries(labels)) {
    if (typeof name !== "string") {
      throw new Error(`Invalid tool name for ${sidPath}`);
    }
    if (name.trim() && name.trim().toLowerCase() !== "*unidentified*") {
      tools.set(sidPath.replace(/^\//, ""), name);
    }
  }
  return tools;
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const manifest = readFullExportManifest(options.manifest);
  const stil = parseStil(new TextDecoder("windows-1252").decode(
    readFileSync(path.join(options.hvsc, "DOCUMENTS", "STIL.txt")),
  ));
  const tools = options.tools ? readTools(options.tools) : undefined;
  const database = new Database(options.sqlite, { readonly: true, strict: true });
  try {
    const exported = loadFullExportTracks(database);
    const tracks: CoverTrack[] = [];
    const headers = new Map<string, Pick<CoverTrack, "author" | "startSong">>();
    for (const [ordinal, sidPath] of exported.sidPaths.entries()) {
      let header = headers.get(sidPath);
      if (!header && sidPath.startsWith("MUSICIANS/") && stil.has(sidPath)) {
        header = await parseSidFile(path.join(options.hvsc, sidPath));
        headers.set(sidPath, header);
      }
      tracks.push({ sidPath, songIndex: exported.songIndexes[ordinal]!,
        author: header?.author ?? "", startSong: header?.startSong ?? 1 });
    }
    const vectors = loadWeightedVectors(database, exported, manifest.vector_weights);
    const covers = coverAuc(tracks, vectors, coverPairs(tracks, stil), options.coverBaseline);
    const seeds = sampleOrdinals(exported.trackCount, options.seeds || exported.trackCount, 20_260_730);
    const measureTools = (targets: Int32Array, slots: number) =>
      sameToolShare(exported.sidPaths, targets, slots, seeds, options.k, options.maxToolShare, tools);
    const neighbours = loadFullExportNeighbours(database, exported, manifest.neighbor_count_per_track);
    const toolChecks = [{ bundle: options.sqlite, ...measureTools(neighbours.targets, neighbours.neighboursPerTrack) }];
    for (const tinyPath of options.tiny) {
      const tiny = await decodeTinyNeighbourGraph(tinyPath);
      if (tiny.trackCount !== exported.trackCount || tiny.fileOrdinalByTrack.some(
        (file, track) => file !== exported.fileOrdinalByTrack[track],
      )) {
        throw new Error(`Track layout of ${tinyPath} differs from the full export.`);
      }
      toolChecks.push({ bundle: tinyPath, ...measureTools(tiny.targets, tiny.neighborsPerTrack) });
    }

    const results = { coverAuc: covers, sameToolShare: toolChecks };
    const output = `${JSON.stringify(results, null, 2)}\n`;
    process.stdout.write(output);
    if (options.json) {
      writeFileSync(options.json, output);
    }
    if (covers.status === "fail" || toolChecks.some((check) => check.status === "fail")) {
      process.exitCode = 1;
    }
  } finally {
    database.close();
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
