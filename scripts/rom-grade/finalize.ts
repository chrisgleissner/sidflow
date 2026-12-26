/** Finalization of a grading run: grading-results.jsonl (schema sidflow-rom-grading-results-1, read by the sidromdep generator)
 * and a gzipped full-detail export for research.
 *
 *   bun scripts/rom-grade/finalize.ts <output dir> [--allow-partial] [--declare-scope] [--carry-over <results.jsonl>]... [--compared <rows.jsonl>]
 *
 * Refuses when the checkpoint is incomplete for the full HVSC scope, was written under a different methodology identity, corpus or
 * Songlengths.md5 (scope.json and the checkpoint header), or contains a record outside the scope, a duplicate, a record whose horizon
 * differs from its scope job's, or an unmeasured lane. --allow-partial writes what exists but keeps the full-HVSC counts in the header, so the consumer reports it as
 * incomplete. --carry-over takes the grades of files that an earlier release contains unchanged: a grade belongs to the file's content.
 * --compared takes the rows of compare-v5.ts. Rows of this run win over both. --declare-scope (validation only) writes a self-consistent header for the graded subset and marks the profile. */
import { createReadStream, createWriteStream, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { createGzip } from "node:zlib";
import { once } from "node:events";
import { REFERENCE_ROM_SHA256, romSetId } from "../../packages/sidflow-common/src/rom-eligibility.js";
import { fullScope, type Scope } from "./full-scope.js";
import { frozenOptions, methodologyIdentity, type MethodologyIdentity } from "./methodology-id.js";
import type { PoolRecord } from "./pool.js";
import { LANE_FIELDS, laneGrades } from "./summary.js";

export const RESULTS_SCHEMA = "sidflow-rom-grading-results-1";
export interface FinalizeOptions { allowPartial: boolean; declareScope: boolean; carryOver?: string[]; compared?: string }
/** Injectable inputs (tests); by default the current methodology identity and the scope of the HVSC tree. */
export interface FinalizeInputs { identity?: Pick<MethodologyIdentity, "id" | "binaries">; scope?: Scope }

export async function finalize(out: string, options: FinalizeOptions, inputs: FinalizeInputs = {}): Promise<{ rows: number; complete: boolean; resultsFile: string }> {
  const identity = inputs.identity ?? await methodologyIdentity();
  const scope = inputs.scope ?? await fullScope();
  const sidecar = JSON.parse(readFileSync(path.join(out, "scope.json"), "utf8")) as { corpusId: string; songlengthsSha256?: string; maxJobs: number | null };
  if (sidecar.corpusId !== scope.corpusId) throw new Error("Output directory was produced for a different HVSC corpus");
  if (sidecar.songlengthsSha256 !== scope.songlengthsSha256) throw new Error("Output directory was produced with a different Songlengths.md5");
  const jobByKey = new Map(scope.jobs.map(j => [`${j.sha256}#${j.song}`, j]));
  const lines: Array<{ md5: string; song: number; methodologyId?: string; grades: Record<string, number>; research?: string }> = [];
  const seen = new Set<string>();
  let first = true;
  for await (const line of createInterface({ input: createReadStream(path.join(out, "checkpoint.jsonl"), { encoding: "utf8" }), crlfDelay: Infinity })) {
    if (!line) continue;
    if (first) {
      first = false;
      const header = JSON.parse(line) as { identity: string | null; binding?: { corpusId?: string; songlengthsSha256?: string } };
      if (header.identity !== identity.id) throw new Error(`Checkpoint methodology ${header.identity} differs from the current ${identity.id}`);
      if (header.binding?.corpusId !== scope.corpusId || header.binding?.songlengthsSha256 !== scope.songlengthsSha256)
        throw new Error("Checkpoint was written for a different HVSC corpus or Songlengths.md5");
      continue;
    }
    const record = JSON.parse(line) as PoolRecord;
    const job = jobByKey.get(record.key);
    if (!job || record.key !== `${record.grade.sha256}#${record.grade.song}`) throw new Error(`Checkpoint record ${record.key} is not in the HVSC scope`);
    const md5 = job.md5;
    if (record.grade.seconds !== job.seconds) throw new Error(`Checkpoint record ${record.key} was graded over ${record.grade.seconds} s, the scope horizon is ${job.seconds} s`);
    if (seen.has(record.key)) throw new Error(`Duplicate checkpoint record ${record.key}`);
    seen.add(record.key);
    const g = laneGrades(record), grades: Record<string, number> = {};
    for (const lane of LANE_FIELDS) { if (g[lane] === null) throw new Error(`Unmeasured lane ${lane} in ${record.key}`); grades[lane] = g[lane]!; }
    lines.push({ md5, song: record.grade.song, grades, research: JSON.stringify({ md5, song: record.grade.song, grade: record.grade, jsCpuSeconds: record.jsCpuSeconds }) });
  }
  // The grades of files whose content the scope shares with an earlier release, and those of the direct comparison.
  const keyOf = new Map(scope.jobs.map(j => [`${j.md5}#${j.song}`, `${j.sha256}#${j.song}`]));
  const take = (row: { md5: string; song: number; methodologyId: string; grades: Record<string, number> }): number => {
    const key = keyOf.get(`${row.md5}#${row.song}`);
    if (key === undefined || seen.has(key)) return 0;
    seen.add(key);
    lines.push({ md5: row.md5, song: row.song, methodologyId: row.methodologyId, grades: row.grades });
    return 1;
  };
  const rowsOf = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  const carriedOver = (options.carryOver ?? []).map(file => {
    const [head, ...rows] = rowsOf(file);
    if (head?.record !== "header" || head.schema !== RESULTS_SCHEMA) throw new Error(`${file} holds no grading results`);
    return { hvscRelease: head.hvscRelease, methodologyId: head.methodologyId, subtunes: rows.reduce((sum, row) => sum + take({ methodologyId: head.methodologyId, ...row }), 0) };
  });
  const comparedRows = options.compared ? rowsOf(options.compared) : [];
  const compared = comparedRows.reduce((sum, row) => sum + take(row), 0);
  const complete = lines.length === scope.subtunes && scope.jobs.every(j => seen.has(`${j.sha256}#${j.song}`));
  if (!complete && !options.allowPartial && !options.declareScope) throw new Error(`Grading incomplete: ${lines.length} of ${scope.subtunes} subtunes graded`);
  lines.sort((a, b) => a.md5 < b.md5 ? -1 : a.md5 > b.md5 ? 1 : a.song - b.song);
  const declared = options.declareScope && !complete;
  const files = declared ? new Set(lines.map(l => l.md5)).size : scope.files, subtunes = declared ? lines.length : scope.subtunes;
  const header = {
    record: "header", schema: RESULTS_SCHEMA, methodologyId: identity.id, hvscRelease: scope.release, corpusId: scope.corpusId, songlengthsSha256: scope.songlengthsSha256, files, subtunes,
    profile: {
      romSetId: romSetId(), romSha256: REFERENCE_ROM_SHA256, engines: ["sidlite", "residfp"], lanes: ["none", "kernal+basic"], frozen: frozenOptions(), binaries: identity.binaries,
      scope: complete ? "full" : declared ? "declared-bounded-validation-only" : "partial", gradedSubtunes: lines.length,
      ...(carriedOver.length ? { carriedOver } : {}),
      ...(compared ? { compared: { methodologyId: comparedRows[0].methodologyId, engine: comparedRows[0].engine, subtunes: compared } } : {}),
    },
  };
  const resultsFile = path.join(out, "grading-results.jsonl");
  writeFileSync(resultsFile, [JSON.stringify(header), ...lines.map(l => JSON.stringify({ record: "grade", md5: l.md5, song: l.song, methodologyId: l.methodologyId ?? identity.id, grades: l.grades }))].join("\n") + "\n");
  const gz = createGzip({ level: 9 }), sink = createWriteStream(path.join(out, "research-export.jsonl.gz"));
  gz.pipe(sink);
  gz.write(JSON.stringify({ record: "header", schema: "sidflow-rom-grading-research-1", methodologyId: identity.id, methodology: identity, corpusId: scope.corpusId, subtunes: lines.filter(l => l.research).length }) + "\n");
  for (const l of lines) if (l.research && !gz.write(l.research + "\n")) await once(gz, "drain");
  gz.end();
  await once(sink, "close");
  console.error(`finalized ${lines.length} subtunes (${complete ? "complete" : "partial"}) -> ${resultsFile}`);
  return { rows: lines.length, complete, resultsFile };
}

if (import.meta.main) {
  const out = process.argv[2];
  if (!out) throw new Error("usage: finalize.ts <output dir> [--allow-partial] [--declare-scope]");
  await finalize(path.resolve(out), { allowPartial: process.argv.includes("--allow-partial"), declareScope: process.argv.includes("--declare-scope"),
    carryOver: process.argv.flatMap((arg, i) => arg === "--carry-over" ? [path.resolve(process.argv[i + 1]!)] : []),
    compared: process.argv.includes("--compared") ? path.resolve(process.argv[process.argv.indexOf("--compared") + 1]!) : undefined });
}
