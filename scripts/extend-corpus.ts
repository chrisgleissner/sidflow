#!/usr/bin/env bun
/**
 * Extends a published feature set to a newer HVSC release without analysing it all again.
 *
 *   plan   compares two HVSC trees and links the files that need analysis into a small tree of their own
 *   merge  joins the published features with those of the new files and writes classification records
 *
 * A song's features depend on its file, the render engine and the analysis code only, so an unchanged file keeps
 * them. Ratings and similarity vectors are relative to the whole corpus, so `merge` derives them again for every song,
 * with the functions that `sidflow-classify` uses. Its output directory is a `classifiedPath` for `export-similarity`.
 *
 *   bun scripts/extend-corpus.ts plan --from <C64Music> --to <C64Music> --out <dir>
 *   bun scripts/extend-corpus.ts merge --base <features.jsonl.gz> --plan <dir>/plan.json \
 *     --added <features_*.jsonl> --sid-engine sidlite --render-engine wasm --out <dir> [--skip <sid path>]...
 *
 * A file without features ends the merge. --skip leaves out one that SIDFlow cannot play.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, copyFile, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { createGunzip } from "node:zlib";
import type { FeatureVector } from "../packages/sidflow-classify/src/index.js";
import {
  buildDeterministicRatingModel,
  buildRatingQuantiles,
  computeRawRatingScores,
  predictDeterministicRatings,
} from "../packages/sidflow-classify/src/deterministic-ratings.js";
import { buildSimilarityVector } from "../packages/sidflow-classify/src/similarity-vector.js";

/** Lines per output file: the exporter reads each file into one string. */
const RECORDS_PER_FILE = 10_000;

export interface CorpusPlan {
  /** Files that are new or whose content changed. */
  analyse: string[];
  /** New path of a file whose content exists unchanged under an old path. */
  moved: Record<string, string>;
  /** Files of the old release that keep their path and content. */
  kept: string[];
}

export interface FeatureRow {
  sid_path: string;
  song_index: number;
  features: FeatureVector;
}

export function planCorpus(from: ReadonlyMap<string, string>, to: ReadonlyMap<string, string>): CorpusPlan {
  const oldPathOf = new Map([...from].map(([file, digest]) => [digest, file]));
  const plan: CorpusPlan = { analyse: [], moved: {}, kept: [] };
  for (const [file, digest] of [...to].sort(([left], [right]) => (left < right ? -1 : 1))) {
    const oldPath = oldPathOf.get(digest);
    if (from.get(file) === digest) plan.kept.push(file);
    else if (oldPath !== undefined) plan.moved[file] = oldPath;
    else plan.analyse.push(file);
  }
  return plan;
}

/** Joins both feature sets into the plan's corpus, and fails when a file of the plan has no features. */
export function mergeFeatures(base: readonly FeatureRow[], added: readonly FeatureRow[], plan: CorpusPlan): FeatureRow[] {
  const byFile = (rows: readonly FeatureRow[]) => Map.groupBy(rows, (row) => row.sid_path);
  const [old, fresh] = [byFile(base), byFile(added)];
  const take = (source: Map<string, FeatureRow[]>, from: string, as = from) => {
    const rows = source.get(from);
    if (!rows) throw new Error(`No features for ${from}`);
    return rows.map((row) => ({ ...row, sid_path: as }));
  };
  return [
    ...plan.kept.flatMap((file) => take(old, file)),
    ...Object.entries(plan.moved).flatMap(([file, from]) => take(old, from, file)),
    ...plan.analyse.flatMap((file) => take(fresh, file)),
  ];
}

export function classifyRows(rows: readonly FeatureRow[], engines: { sid: string; render: string }, classifiedAt: string) {
  const model = buildDeterministicRatingModel(rows.map(({ features }) => ({ features, renderEngine: engines.render })));
  const quantiles = buildRatingQuantiles(rows.map(({ features }) => computeRawRatingScores(model, features)));
  if (quantiles) model.ratingQuantiles = quantiles;
  return rows.map((row) => ({
    sid_path: row.sid_path,
    song_index: row.song_index,
    ratings: predictDeterministicRatings(model, row.features).ratings,
    source: "auto" as const,
    classified_at: classifiedAt,
    render_engine: engines.render,
    sid_engine: engines.sid,
    features: row.features,
    vector: buildSimilarityVector(model, row.features),
  }));
}

async function hashTree(root: string): Promise<Map<string, string>> {
  const digests = new Map<string, string>();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".sid")) continue;
    const file = path.join(entry.parentPath, entry.name);
    const name = path.relative(root, file).split(path.sep).join("/");
    digests.set(name, createHash("sha256").update(await readFile(file)).digest("hex"));
  }
  return digests;
}

async function readFeatures(file: string): Promise<FeatureRow[]> {
  const rows: FeatureRow[] = [];
  const raw = createReadStream(file);
  const input = file.endsWith(".gz") ? raw.pipe(createGunzip()) : raw;
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const { sid_path, song_index, features } = JSON.parse(line) as FeatureRow;
    rows.push({ sid_path, song_index: song_index ?? 1, features });
  }
  return rows;
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      from: { type: "string" }, to: { type: "string" }, out: { type: "string" }, base: { type: "string" },
      plan: { type: "string" }, skip: { type: "string", multiple: true }, added: { type: "string", multiple: true },
      "sid-engine": { type: "string" }, "render-engine": { type: "string", default: "wasm" },
    },
  });
  const need = (name: keyof typeof values): string => {
    const value = values[name];
    if (typeof value !== "string") throw new Error(`--${name} is required`);
    return value;
  };
  const out = need("out");
  await mkdir(out, { recursive: true });
  if (positionals[0] === "plan") {
    const [from, to] = [need("from"), need("to")];
    const plan = planCorpus(await hashTree(from), await hashTree(to));
    const target = path.join(out, "C64Music");
    for (const file of [...plan.analyse, "DOCUMENTS/Songlengths.md5"]) {
      const copy = path.join(target, file);
      await mkdir(path.dirname(copy), { recursive: true });
      // A link saves space; another file system needs a copy.
      await link(path.join(to, file), copy).catch(() => copyFile(path.join(to, file), copy));
    }
    await writeFile(path.join(out, "plan.json"), JSON.stringify(plan));
    console.log(`${plan.kept.length} kept, ${Object.keys(plan.moved).length} moved, ${plan.analyse.length} to analyse in ${target}`);
  } else if (positionals[0] === "merge") {
    const base = await readFeatures(need("base"));
    const added = (await Promise.all((values.added ?? []).map(readFeatures))).flat();
    const plan: CorpusPlan = values.plan
      ? JSON.parse(await readFile(values.plan, "utf8"))
      : { analyse: [], moved: {}, kept: [...new Set(base.map((row) => row.sid_path))] };
    for (const file of values.skip ?? []) {
      if (!plan.analyse.includes(file)) throw new Error(`--skip ${file} is not a file to analyse`);
      plan.analyse.splice(plan.analyse.indexOf(file), 1);
    }
    const rows = mergeFeatures(base, added, plan);
    const now = new Date().toISOString();
    const records = classifyRows(rows, { sid: need("sid-engine"), render: need("render-engine") }, now);
    for (let start = 0; start < records.length; start += RECORDS_PER_FILE) {
      const stream = createWriteStream(path.join(out, `classification_${String(start / RECORDS_PER_FILE).padStart(4, "0")}.jsonl`));
      for (const record of records.slice(start, start + RECORDS_PER_FILE)) stream.write(`${JSON.stringify(record)}\n`);
      await new Promise<void>((resolve, reject) => stream.on("error", reject).end(resolve));
    }
    console.log(`${records.length} songs of ${new Set(rows.map((row) => row.sid_path)).size} files written to ${out}`);
  } else {
    throw new Error("Usage: extend-corpus.ts plan|merge (see the head of this file)");
  }
}

if (import.meta.main) await main();
