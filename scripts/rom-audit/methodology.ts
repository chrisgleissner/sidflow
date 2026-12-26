/** Versioned evidence policy (methodology 4): decisions come from lockstep renders on the shipping engine. */
import type { RomAuditEngine } from "../../packages/sidflow-common/src/rom-eligibility.js";
export const METHODOLOGY = "rom-audit-4";
export const CENSUS_SCHEMA = "sidflow-rom-census-2";
export const ROM_MASKS = [0, 1, 2, 3, 4, 5, 6, 7] as const;
/** The ROM sets C64 Commander can create (KERNAL=1, BASIC=2, CHARGEN=4): nothing, or KERNAL+BASIC with CHARGEN null. */
export const CONSUMER_MASKS = [0, 3] as const;
export type Compatibility = "compatible" | "incompatible" | "unknown";
export interface Horizon {
  token: string | null;
  seconds: number;
  documentedSeconds: number | null;
  source: "Songlengths.md5";
  limitation: string;
}
/** Do not use parseSonglengthValue here: it drops invalid tokens and shifts subtunes. */
export function observationHorizon(token: string | undefined, minimum = 10): Horizon {
  if (!Number.isFinite(minimum) || minimum <= 0) throw new Error("Invalid minimum observation duration");
  const match = token?.match(/^(\d+):([0-5]\d)(?:\.(\d{1,3}))?$/);
  // Keep the metadata's millisecond precision until the final division. Adding
  // fractional seconds twice produces 66.38499999999999 for 1:01.385 + 5s.
  const parsedMs = match ? (Number(match[1]) * 60 + Number(match[2])) * 1000 + Number((match[3] ?? "0").padEnd(3, "0")) : 0;
  const durationMs = Number.isSafeInteger(parsedMs) && parsedMs > 0 ? parsedMs : 0;
  const minimumMs = Math.ceil(minimum * 1000);
  if (!Number.isSafeInteger(minimumMs) || minimumMs > 3600000) throw new Error("Unsupported minimum observation duration");
  return {
    token: token ?? null, seconds: Math.max(minimumMs, durationMs > 0 ? durationMs + 5000 : 300000) / 1000,
    documentedSeconds: durationMs > 0 ? durationMs / 1000 : null, source: "Songlengths.md5",
    limitation: durationMs > 0 ? "Documented duration plus 5s ending margin; loop recurrence and interactivity unproven"
      : "Unknown/invalid duration: 300s fallback is exploratory; coverage unresolved",
  };
}

export type LaneFill = "zero" | "ff" | "random" | "inverse" | "stale-basic";
/**
 * The null-bank contents each Commander ROM set must be insensitive to. Every subtune gets the core lanes: for the supplied set one
 * lane whose CHARGEN holds the bitwise complement of the authentic image (every bit of every byte differs from the reference), for
 * the nothing-supplied set four fills (these diverge within a fraction of a second for almost every program, so they are cheap).
 * A deterministic sample of subtunes ("extended") additionally gets a repeat of the reference and three more fills of the supplied
 * set; the sample cross-checks that the single core lane gives the same decision as all fills.
 */
export const LANE_FILLS: Record<"full" | "none", readonly LaneFill[]> = { full: ["inverse"], none: ["zero", "ff", "random", "stale-basic"] };
export const EXTENDED_FULL_FILLS: readonly LaneFill[] = ["inverse", "zero", "ff", "random"];
export const laneFillsOf = (extended: boolean): Record<"full" | "none", readonly LaneFill[]> => ({ full: extended ? EXTENDED_FULL_FILLS : LANE_FILLS.full, none: LANE_FILLS.none });
/** Deterministic selection of the cross-check sample: one subtune in every `every`, by content hash. */
export const isExtendedSample = (sha256: string, every: number): boolean => every > 0 && Number.parseInt(sha256.slice(0, 8), 16) % every === 0;
/**
 * `stopped`: the lane's engine ended (an illegal opcode or an exception) while the reference was still running. The engine
 * reports an illegal opcode with its message only some of the time, so the reason is deliberately not part of the evidence.
 */
export type LaneOutcome = "identical" | "different" | "equivalent" | "audible-difference" | "stopped" | "reference-failed" | "trace-dropped";
export interface LaneResult {
  listener?: import("./listener.js").ListenerEvidence;
  /** Actual engine output ended here; the rest of the compared audio is silence. */
  stoppedAtSample?: number;
  /**
   * `full`: KERNAL and BASIC supplied, CHARGEN null. `none`: nothing supplied. `fill`: what the null banks held:
   * zeros, 0xFF, a fixed pseudo-random pattern, or (none only) the authentic BASIC image left behind by an
   * earlier playback in the same engine instance.
   */
  set: "full" | "none"; fill: LaneFill;
  outcome: LaneOutcome; samples: number; writes: number; firstDifferenceSample: number | null; message: string;
  pcmSha256: string; traceSha256: string;
}
export interface ReferenceResult {
  /** Diagnosed CPU halt: actual output ends here, then explicit playback silence. */
  stoppedAtSample?: number;
  outcome: "clean" | "failed" | "trace-dropped"; samples: number; writes: number; message: string;
  pcmSha256: string; traceSha256: string;
  /** An independent reference player (extended sample only): determinism for this subtune. */
  repeat: "identical" | "different" | "failed" | "not-run";
}
export interface EngineRun { comparison?: "listener-v1"; engine: RomAuditEngine; /** Cross-check sample: repeat lane and all supplied-set fills. */ extended: boolean; reference: ReferenceResult; lanes: LaneResult[] }
/** One checkpoint line: everything measured for one subtune. */
export interface CensusRecord {
  schema: typeof CENSUS_SCHEMA; sha256: string; song: number; seconds: number; sampleRate: number; runs: EngineRun[];
  /** A job that timed out or threw is recorded, not retried forever: every decision for it is unknown. */
  failure?: { reason: "timeout" | "exception"; message: string };
}
export interface Assessment { state: Compatibility; reason: string }

const unknown = (reason: string): Assessment => ({ state: "unknown", reason });
/**
 * Decision for one ROM set of one engine run. listener-v1 returns a concrete
 * compatible/incompatible result for successful observations; the exact branch
 * below is retained for research comparator regressions.
 * - mask 3 / mask 0: compatible only if every fill of the null banks matches the reference through
 *   the whole horizon. Everything else is unknown: a variant that stops is not turned into `incompatible`
 *   because the engine does not reliably say why it stopped.
 * - every other mask is not a configuration the consumer can create: unknown.
 * Anything short of the documented duration plus margin, or without a documented duration, is unknown.
 */
export function assessMask(run: EngineRun | undefined, horizon: Horizon, observedSeconds: number, sampleRate: number, mask: number): Assessment {
  const canonical = observationHorizon(typeof horizon?.token === "string" ? horizon.token : undefined, 0.001);
  if (!horizon || !Number.isFinite(horizon.seconds) || horizon.seconds <= 0 || horizon.seconds > 3600 || horizon.documentedSeconds !== canonical.documentedSeconds ||
      horizon.source !== "Songlengths.md5" || horizon.seconds < canonical.seconds || Math.round(horizon.seconds * 1000) / 1000 !== horizon.seconds)
    return unknown("invalid-observation-horizon");
  if (!run) return unknown("experiment-pending");
  if (!(CONSUMER_MASKS as readonly number[]).includes(mask)) return unknown("not-a-consumer-rom-set");
  if (!Number.isFinite(observedSeconds) || observedSeconds <= 0) return unknown("invalid-observation");
  const wanted = Math.round(observedSeconds * sampleRate) * 2;
  const ref = run.reference;
  if (ref.outcome !== "clean" || ref.samples !== wanted) return unknown("reference-failed");
  // Reproducibility: the extended sample re-ran the reference; otherwise an identical independent lane is the evidence.
  if (run.extended ? ref.repeat !== "identical" : ref.repeat !== "not-run") return unknown("reference-unstable");
  if (horizon.documentedSeconds === null) return unknown("observation-horizon-incomplete");
  if (observedSeconds < horizon.seconds) return unknown("observation-horizon-incomplete");
  const set = mask === 3 ? "full" : "none";
  if (run.comparison === "listener-v1") {
    const lanes = run.lanes.filter(l => l.set === set);
    if (lanes.length !== 1 || lanes[0]!.fill !== "zero") return unknown("experiment-pending");
    const lane = lanes[0]!;
    if (lane.outcome === "audible-difference" || lane.outcome === "stopped")
      return { state: "incompatible", reason: lane.outcome === "stopped" ? "playback-stopped" : "audible-output-difference" };
    if (lane.outcome === "equivalent" && lane.samples === wanted && lane.listener?.audible === false)
      return { state: "compatible", reason: "listener-equivalent-through-documented-horizon" };
    return unknown("non-tune-error");
  }
  const lanes = run.lanes.filter(l => l.set === set), fills = laneFillsOf(run.extended)[set];
  if (lanes.length !== fills.length || !fills.every(f => lanes.some(l => l.fill === f))) return unknown("experiment-pending");
  if (lanes.every(l => l.outcome === "identical" && l.samples === wanted)) return { state: "compatible", reason: "identical-for-every-null-bank-fill-through-documented-horizon" };
  if (lanes.some(l => l.outcome === "reference-failed" || l.outcome === "trace-dropped")) return unknown("non-tune-error");
  if (lanes.some(l => l.outcome === "identical")) return unknown("depends-on-null-bank-content");
  if (lanes.some(l => l.outcome === "stopped")) return unknown("variant-stopped");
  return unknown("output-diverges");
}

/**
 * Cross-check for the extended sample: the decision from the core lanes alone (what every other subtune gets) must not be more
 * permissive than the decision from all lanes. Returns the masks where it is.
 */
export function crossCheckDisagreements(run: EngineRun, horizon: Horizon, observedSeconds: number, sampleRate: number): number[] {
  if (!run.extended || run.comparison === "listener-v1") return [];
  const core: EngineRun = { ...run, extended: false, reference: { ...run.reference, repeat: "not-run" },
    lanes: run.lanes.filter(l => (LANE_FILLS[l.set] as readonly LaneFill[]).includes(l.fill)) };
  return (CONSUMER_MASKS as readonly number[]).filter(mask =>
    assessMask(core, horizon, observedSeconds, sampleRate, mask).state === "compatible" && assessMask(run, horizon, observedSeconds, sampleRate, mask).state !== "compatible");
}

/** Reject corrupt checkpoint structures rather than interpreting them as evidence. */
export function validateRecord(record: CensusRecord, engines: readonly RomAuditEngine[], requiredSets:readonly ("full"|"none")[]=["full","none"]): void {
  if(new Set(requiredSets).size!==requiredSets.length||requiredSets.some(s=>s!=="full"&&s!=="none"))throw new Error("Invalid required ROM sets");
  const hex = (v: unknown): boolean => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
  if (record?.schema !== CENSUS_SCHEMA || !hex(record.sha256) || !Number.isSafeInteger(record.song) || record.song < 1 || record.song > 256 ||
      !Number.isFinite(record.seconds) || record.seconds <= 0 || record.seconds > 3600 || Math.round(record.seconds * 1000) / 1000 !== record.seconds ||
      record.sampleRate !== 48000 || !Array.isArray(record.runs))
    throw new Error("Invalid census record header");
  if (record.failure !== undefined) {
    if (!["timeout", "exception"].includes(record.failure.reason) || typeof record.failure.message !== "string" || record.runs.length !== 0)
      throw new Error("Invalid census failure record");
    return;
  }
  if (record.runs.length !== engines.length) throw new Error("Invalid census record header");
  const wanted = Math.round(record.seconds * record.sampleRate) * 2;
  record.runs.forEach((run, index) => {
    if (run?.engine !== engines[index]) throw new Error("Census record engine order mismatch");
    const ref = run.reference;
    if (!ref || !["clean", "failed", "trace-dropped"].includes(ref.outcome) || !Number.isSafeInteger(ref.samples) || ref.samples < 0 || !Number.isSafeInteger(ref.writes) ||
        ref.writes < 0 || !hex(ref.pcmSha256) || !hex(ref.traceSha256) || !["identical", "different", "failed", "not-run"].includes(ref.repeat) || typeof run.extended !== "boolean" || (run.extended ? ref.repeat === "not-run" : ref.repeat !== "not-run") ||
        (ref.outcome === "clean" && ref.samples !== wanted))
      throw new Error("Invalid census reference");
    if (ref.stoppedAtSample !== undefined && (run.comparison !== "listener-v1" ||
        !Number.isSafeInteger(ref.stoppedAtSample) || ref.stoppedAtSample < 0 || ref.stoppedAtSample >= ref.samples ||
        typeof ref.message !== "string" || !ref.message.startsWith("Illegal instruction $")))
      throw new Error("Invalid reference stop position");
    if (run.comparison !== undefined && run.comparison !== "listener-v1") throw new Error("Invalid comparison policy");
    const fills: Record<"full" | "none", readonly LaneFill[]> = run.comparison === "listener-v1" ? { full: ["zero"] as const, none: ["zero"] as const } : laneFillsOf(run.extended);
    if (!Array.isArray(run.lanes) || run.lanes.length !== requiredSets.reduce((n,set)=>n+fills[set].length,0)) throw new Error("Invalid census lanes");
    const seen = new Set<string>();
    for (const lane of run.lanes) {
      const key = `${lane.set}/${lane.fill}`;
      if (!requiredSets.includes(lane.set) || !(fills[lane.set] ?? []).includes(lane.fill) || seen.has(key) ||
          !["identical", "different", "equivalent", "audible-difference", "stopped", "reference-failed", "trace-dropped"].includes(lane.outcome) ||
          !Number.isSafeInteger(lane.samples) || lane.samples < 0 || !Number.isSafeInteger(lane.writes) || lane.writes < 0 || !hex(lane.pcmSha256) || !hex(lane.traceSha256) ||
          (lane.outcome === "identical" && (ref.outcome !== "clean" || lane.samples !== wanted || lane.pcmSha256 !== ref.pcmSha256 || lane.traceSha256 !== ref.traceSha256 || lane.writes !== ref.writes)) ||
          (lane.firstDifferenceSample !== null && (!Number.isSafeInteger(lane.firstDifferenceSample) || lane.firstDifferenceSample < 0)))
        throw new Error(`Invalid census lane ${key}`);
      if (lane.stoppedAtSample !== undefined && (run.comparison !== "listener-v1" || !Number.isSafeInteger(lane.stoppedAtSample) || lane.stoppedAtSample < 0 || lane.stoppedAtSample > lane.samples))
        throw new Error("Invalid decoder stop position");
      if (run.comparison === "listener-v1") {
        if (!["equivalent", "audible-difference", "stopped", "reference-failed", "trace-dropped"].includes(lane.outcome)) throw new Error("Invalid listener outcome");
        const evidence = lane.listener;
        if (["equivalent", "audible-difference"].includes(lane.outcome) && (!evidence || evidence.policy !== "listener-v1" ||
            !["register-equivalent", "spectral"].includes(evidence.method) || !Number.isSafeInteger(evidence.windows) || evidence.windows < 0 || evidence.windows > Math.ceil(wanted / 2048) ||
            !Number.isSafeInteger(evidence.differentWindows) || evidence.differentWindows < 0 || evidence.differentWindows > evidence.windows ||
            !Number.isFinite(evidence.maxDistance) || evidence.maxDistance < 0 ||
            !Number.isFinite(evidence.maxAbsoluteDifference) || evidence.maxAbsoluteDifference < 0 ||
            (lane.outcome === "equivalent" ? evidence.audible !== false || lane.samples !== wanted || evidence.windows !== Math.ceil(wanted / 2048) : evidence.audible !== true || evidence.method !== "spectral" || (evidence.differentWindows < 2 && !(evidence.differentWindows === 1 && evidence.maxDistance > 0.8 && evidence.maxAbsoluteDifference > 0.03)))))
          throw new Error("Invalid listener evidence");
      } else if (lane.listener || ["equivalent", "audible-difference"].includes(lane.outcome)) throw new Error("Listener evidence in exact run");
      seen.add(key);
    }
    if ((ref.repeat === "identical") && ref.outcome !== "clean") throw new Error("Contradictory reference repeat");
  });
}

/**
 * Does the SID header name the model of every chip? PSID v2+ flags: bits 4-5 first chip, 6-7 second, 8-9 third, each
 * 0 unknown, 1 MOS6581, 2 MOS8580, 3 either; in version 5 bits 4-5 hold for every chip. Where it does, the consumer's fallback model never applies.
 */
export function headerFixesSidModels(header: { version?: number; flags?: number; secondSidAddress?: number; thirdSidAddress?: number; sidAddresses?: number[] } | undefined): boolean {
  if (!header || !Number.isInteger(header.version) || (header.version as number) < 2 || !Number.isInteger(header.flags)) return false;
  const flags = header.flags as number, chips = header.sidAddresses ? 1 : 1 + (header.secondSidAddress ? 1 : 0) + (header.thirdSidAddress ? 1 : 0);
  for (let chip = 0; chip < chips; chip++) { const model = (flags >> (4 + 2 * chip)) & 3; if (model !== 1 && model !== 2) return false; }
  return true;
}
