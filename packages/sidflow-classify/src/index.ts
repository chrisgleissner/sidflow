import { truncateWavFileToDurationMs } from "./render/wav-truncate.js";
import {
  DEFAULT_RATINGS,
  clampRating,
  createLogger,
  appendCanonicalJsonLines,
  ensureDir,
  loadConfig,
  lookupSongDurationsMs,
  pathExists,
  parseSidFile,
  resolveAutoTagFilePath,
  resolveAutoTagKey,
  resolveManualTagPath,
  resolveMetadataPath,
  resolveRelativeSidPath,
  sidMetadataToJson,
  stringifyDeterministic,
  toPosixRelative,
  updateDirectoryPlaylist,
  writeCanonicalJsonLines,
  writeCanonicalJsonFile,
  FEATURE_SCHEMA_VERSION,
  type AudioFeatures,
  type ClassificationRecord,
  type JsonValue,
  type SidFileMetadata,
  type SidflowConfig,
  type TagRatings,
  withReachableStart
} from "@sidflow/common";
import { queueJsonlWrite, flushWriterQueue, clearWriterQueues, logJsonlPathOnce } from "./jsonl-writer-queue.js";
import { essentiaFeatureExtractor, setUseWorkerPool, FEATURE_EXTRACTION_SAMPLE_RATE } from "./essentia-features.js";
import { 
  FeatureExtractionPool, 
  getFeatureExtractionPool, 
  destroyFeatureExtractionPool 
} from "./feature-extraction-pool.js";
import type { SidAudioEngine, SidTuneInfo } from "libsidplayfp-wasm";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { WasmRendererPool, type RenderPoolLifecycleEvent } from "./render/wasm-render-pool.js";
import { createEngine, resolveClassifyEngine, setEngineFactoryOverride } from "./render/engine-factory.js";
import { indexExtractedSongs, resumeKeyFor } from "./resume-index.js";
import { resolveAnalysisWindow } from "./analysis-window.js";
import {
  createFeatureIntegrityTally,
  featureIntegrityBreach,
  formatFeatureIntegrity,
  recordFeatureIntegrity,
} from "./feature-integrity.js";
import {
  beginResourceTracking,
  resourceWarnings,
  snapshotResourceMetrics,
} from "./classify-resource-metrics.js";
import {
  WAV_HASH_EXTENSION,
  SID_TRACE_EXTENSION,
  SID_TRACE_SIDECAR_VERSION,
  computeFileHash,
  readSidTraceSidecar,
  renderWavWithEngine,
  type RenderExecutionSummary,
  type RenderWavOptions
} from "./render/wav-renderer.js";
import { RenderOrchestrator, type RenderEngine, type RenderFormat } from "./render/render-orchestrator.js";
import { sliceWavFileToRepresentativeStart, trimLeadingSilenceWavFile } from "./render/wav-postprocess.js";
import {
  computeMinRenderSecForRepresentativeWindow,
  DEFAULT_ANALYSIS_SKIP_SEC,
  DEFAULT_ANALYSIS_WINDOW_SEC,
} from "./audio-window.js";
export * from "./sid-register-trace.js";
export * from "./sid-native-features.js";
import { createSidNativeFeatureExtractor, createStrictHybridFeatureExtractor, extractSidNativeFeaturesFromWriteTrace } from "./sid-native-features.js";
import {
  WAV_RENDER_SETTINGS_EXTENSION,
  readWavRenderSettingsSidecar,
  writeWavRenderSettingsSidecar,
  type WavRenderSettingsSidecar,
} from "./wav-render-settings.js";
import { HEARTBEAT_CONFIG, RETRY_CONFIG, createClassifyError, isRecoverableError, isSkippableSidError, withRetry, type ThreadCounters, type WorkerPhase } from "./types/state-machine.js";
import { buildSimilarityVector } from "./similarity-vector.js";
import {
  DeterministicRatingModelBuilder,
  MIN_RECORDS_FOR_RATING_QUANTILES,
  buildRatingQuantiles,
  computeRawRatingScores,
  buildPerceptualVector,
  hasRealisticCompleteFeatureVector,
  inspectFeatureVectorHealth,
  predictDeterministicRatings,
  type DeterministicRatingModel,
} from "./deterministic-ratings.js";
import { ClassificationTelemetryLogger, SongLifecycleLogger, resolveClassificationRunContext } from "./classification-telemetry.js";
import { getRecommendedWorkerCount } from "./system.js";

// Progress reporting configuration
const ANALYSIS_PROGRESS_INTERVAL = 50; // Report every N files during analysis
const AUTOTAG_PROGRESS_INTERVAL = 50; // Report every N files during auto-tagging
const classifyLogger = createLogger("classify");
const DEFAULT_CLASSIFICATION_RENDER_ENGINE: RenderEngine = "wasm";
const FULL_RENDER_SAMPLE_RATE = 44_100;
const LOW_RENDER_SAMPLE_RATE = 22_050;
const MINIMAL_RENDER_SAMPLE_RATE = 11_025;
let degradedSidplayfpCliWarningEmitted = false;
let classifyWarningHook: ((message: string) => void) | null = null;

interface EngineCapabilities {
  supportsTrace: boolean;
  supportsWav: boolean;
}

type ClassificationFeatureMode = "hybrid" | "wav-only";

interface ClassificationRuntimeMode {
  renderEngine: RenderEngine;
  capabilities: EngineCapabilities;
  featureMode: ClassificationFeatureMode;
  captureTrace: boolean;
  degraded: boolean;
  degradedReason: string | null;
}

/** Heartbeat interval for long-running operations (ms) */
const HEARTBEAT_INTERVAL_MS = HEARTBEAT_CONFIG.INTERVAL_MS;

function resolveIntroSkipSec(config: SidflowConfig): number {
  return typeof config.introSkipSec === "number" && Number.isFinite(config.introSkipSec) && config.introSkipSec > 0
    ? config.introSkipSec
    : DEFAULT_ANALYSIS_SKIP_SEC;
}

function resolveMaxClassifySec(config: SidflowConfig): number {
  return typeof config.maxClassifySec === "number" && Number.isFinite(config.maxClassifySec) && config.maxClassifySec > 0
    ? config.maxClassifySec
    : DEFAULT_ANALYSIS_WINDOW_SEC;
}

function isDegradedSidplayfpCliClassificationAllowed(config: SidflowConfig): boolean {
  return config.render?.allowDegradedSidplayfpCli === true;
}

function resolveClassificationPreferredEngine(
  config: SidflowConfig,
  options: { warnOnDegraded?: boolean } = {}
): RenderEngine {
  const preferredEngines = (config.render?.preferredEngines as RenderEngine[] | undefined) ?? [DEFAULT_CLASSIFICATION_RENDER_ENGINE];
  const requestedEngine = preferredEngines[0] ?? DEFAULT_CLASSIFICATION_RENDER_ENGINE;

  if (requestedEngine !== "wasm" && options.warnOnDegraded && !degradedSidplayfpCliWarningEmitted) {
    const warningMessage = `Classification is using preferred engine "${requestedEngine}" instead of "wasm"; SID trace sidecars and SID-native features will be unavailable, so classification accuracy will be reduced.`;
    classifyLogger.warn(warningMessage);
    classifyWarningHook?.(warningMessage);
    degradedSidplayfpCliWarningEmitted = true;
  }

  return requestedEngine;
}

function resolveClassificationFallbackEngine(config: SidflowConfig): RenderEngine | null {
  if (!isDegradedSidplayfpCliClassificationAllowed(config)) {
    return null;
  }

  const preferredEngines = (config.render?.preferredEngines as RenderEngine[] | undefined) ?? [DEFAULT_CLASSIFICATION_RENDER_ENGINE];
  for (const engine of preferredEngines.slice(1)) {
    if (engine === "sidplayfp-cli") {
      return engine;
    }
  }

  return null;
}

function resolveEngineCapabilities(engine: RenderEngine): EngineCapabilities {
  switch (engine) {
    case "wasm":
      return { supportsTrace: true, supportsWav: true };
    case "sidplayfp-cli":
    case "ultimate64":
      return { supportsTrace: false, supportsWav: true };
    default:
      return { supportsTrace: false, supportsWav: false };
  }
}

function buildClassificationRuntimeMode(
  renderEngine: RenderEngine,
  overrides: Partial<Pick<ClassificationRuntimeMode, "featureMode" | "degraded" | "degradedReason">> = {},
): ClassificationRuntimeMode {
  const capabilities = resolveEngineCapabilities(renderEngine);
  const featureMode = overrides.featureMode ?? (capabilities.supportsTrace ? "hybrid" : "wav-only");
  const degraded = overrides.degraded ?? featureMode !== "hybrid";

  return {
    renderEngine,
    capabilities,
    featureMode,
    captureTrace: featureMode === "hybrid" && capabilities.supportsTrace,
    degraded,
    degradedReason: overrides.degradedReason ?? (degraded ? `engine:${renderEngine}:trace-unavailable` : null),
  };
}

function resolveClassificationRuntimeModes(config: SidflowConfig): ClassificationRuntimeMode[] {
  const primaryEngine = resolveClassificationPreferredEngine(config, { warnOnDegraded: true });
  const modes: ClassificationRuntimeMode[] = [buildClassificationRuntimeMode(primaryEngine)];

  if (modes[0].featureMode === "hybrid") {
    const fallbackEngine = resolveClassificationFallbackEngine(config);
    if (fallbackEngine && fallbackEngine !== primaryEngine) {
      modes.push(
        buildClassificationRuntimeMode(fallbackEngine, {
          featureMode: "wav-only",
          degraded: true,
          degradedReason: `retry-fallback:${primaryEngine}->${fallbackEngine}`,
        })
      );
    } else {
      modes.push(
        buildClassificationRuntimeMode(primaryEngine, {
          featureMode: "wav-only",
          degraded: true,
          degradedReason: `retry-disable-trace:${primaryEngine}`,
        })
      );
    }
  }

  return modes.filter((mode, index, allModes) => {
    const key = `${mode.renderEngine}:${mode.featureMode}:${mode.captureTrace}`;
    return allModes.findIndex((candidate) => `${candidate.renderEngine}:${candidate.featureMode}:${candidate.captureTrace}` === key) === index;
  });
}

function applyRuntimeModeToFeatures(
  features: FeatureVector,
  runtimeMode: ClassificationRuntimeMode,
): FeatureVector {
  if (runtimeMode.featureMode !== "wav-only" || typeof features.sidFeatureVariant === "string") {
    return features;
  }

  return {
    ...features,
    sidFeatureVariant: "unavailable",
  };
}

async function persistRenderedWavMetadata(
  wavFile: string,
  config: SidflowConfig,
  maxRenderSec: number,
  overrides: Partial<Pick<WavRenderSettingsSidecar, "renderProfile" | "renderSampleRate" | "truncated" | "fallbackReason">> = {},
  renderState?: { renderEngine: RenderEngine; traceCaptureEnabled: boolean },
): Promise<void> {
  const traceSidecar = await readSidTraceSidecar(wavFile);
  const renderEngine = renderState?.renderEngine ?? resolveClassificationPreferredEngine(config);
  const traceCaptureEnabled = renderState?.traceCaptureEnabled ?? traceSidecar !== null;
  const existingSettings = await readWavRenderSettingsSidecar(wavFile);
  await writeWavRenderSettingsSidecar(wavFile, {
    maxRenderSec: maxRenderSec,
    introSkipSec: resolveIntroSkipSec(config),
    maxClassifySec: resolveMaxClassifySec(config),
    sourceOffsetSec: existingSettings?.sourceOffsetSec ?? 0,
    renderEngine,
    sidEngine: renderEngine === "wasm" ? resolveClassifyEngine() : null,
    traceCaptureEnabled,
    traceSidecarVersion: traceCaptureEnabled && traceSidecar !== null ? SID_TRACE_SIDECAR_VERSION : null,
    renderProfile: overrides.renderProfile ?? existingSettings?.renderProfile ?? null,
    renderSampleRate: overrides.renderSampleRate ?? existingSettings?.renderSampleRate ?? null,
    truncated: overrides.truncated ?? existingSettings?.truncated ?? false,
    fallbackReason: overrides.fallbackReason ?? existingSettings?.fallbackReason ?? null,
  });
}

/**
 * Maximum render duration when creating WAV artifacts (ms).
 * This is used only when the cache artifact does not exist (or when force rebuild is enabled).
 * Configure via maxRenderSec in .sidflow.json.
 *
 * Defaults are chosen to support representative-window extraction (intro skip + analysis window)
 * even when the user does not configure these values explicitly.
 */
function resolveEffectiveMaxRenderSec(config: SidflowConfig): number {
  const rawMaxRenderSec =
    typeof config.maxRenderSec === "number" && Number.isFinite(config.maxRenderSec) && config.maxRenderSec > 0
      ? config.maxRenderSec
      : undefined;

  const maxClassifySec =
    typeof config.maxClassifySec === "number" && Number.isFinite(config.maxClassifySec) && config.maxClassifySec > 0
      ? config.maxClassifySec
      : DEFAULT_ANALYSIS_WINDOW_SEC;

  const introSkipSec =
    typeof config.introSkipSec === "number" && Number.isFinite(config.introSkipSec) && config.introSkipSec > 0
      ? config.introSkipSec
      : DEFAULT_ANALYSIS_SKIP_SEC;

  const defaultMaxRenderSec = computeMinRenderSecForRepresentativeWindow(maxClassifySec, introSkipSec);
  let configuredMaxRenderSec = rawMaxRenderSec ?? defaultMaxRenderSec;

  if (rawMaxRenderSec !== undefined && rawMaxRenderSec < 20) {
    classifyLogger.warn(
      `maxRenderSec (${rawMaxRenderSec}) is below the recommended minimum (20); using 20s.`
    );
    configuredMaxRenderSec = 20;
  }

  const minRenderSec = computeMinRenderSecForRepresentativeWindow(maxClassifySec, introSkipSec);
  if (Number.isFinite(minRenderSec) && minRenderSec > 0 && configuredMaxRenderSec < minRenderSec) {
    // If the user explicitly configured maxRenderSec, respect it (after the minimum clamp above).
    // The caller may adapt analysis-window selection accordingly; here we just warn.
    if (rawMaxRenderSec !== undefined) {
      classifyLogger.warn(
        `maxRenderSec (${configuredMaxRenderSec}) is too small for maxClassifySec (${maxClassifySec}) with introSkipSec (${introSkipSec}); keeping configured value because maxRenderSec was explicitly set.`
      );
      return configuredMaxRenderSec;
    }

    // No explicit maxRenderSec: prefer correctness over a silent failure.
    classifyLogger.warn(
      `maxRenderSec (${configuredMaxRenderSec}) is too small for maxClassifySec (${maxClassifySec}) with introSkipSec (${introSkipSec}); using ${minRenderSec.toFixed(
        2
      )}s to allow representative-window extraction after skipping the intro.`
    );
    return minRenderSec;
  }

  return configuredMaxRenderSec;
}

function getMaxClassificationRenderMs(config: SidflowConfig): number {
  return resolveEffectiveMaxRenderSec(config) * 1000;
}

function withFeatureExtractionPool(
  plan: ClassificationPlan,
  featureExtractor: FeatureExtractor,
  requestedThreads?: number,
): FeatureExtractor {
  const preferredEngines = (plan.config.render?.preferredEngines as RenderEngine[]) ?? ["wasm"];
  const selectedEngine = preferredEngines[0] ?? "wasm";
  const hasWasm = selectedEngine === "wasm";
  const resolvedThreads = resolveThreadCount(requestedThreads ?? plan.config.threads);
  const wantWorkers = resolvedThreads > 1;

  if (!hasWasm || !wantWorkers) {
    return featureExtractor;
  }

  // Keep the main thread responsive: run CPU-bound extraction in worker threads.
  const pool = getFeatureExtractionPool(resolvedThreads);
  return async ({ wavFile, sidFile }) => {
    try {
      return await pool.extract(wavFile, sidFile);
    } catch {
      return featureExtractor({ wavFile, sidFile });
    }
  };
}

export type ThreadPhase = "analyzing" | "building" | "metadata" | "tagging";

/**
 * Thread activity update with structured logging support.
 * Backward compatible with existing consumers while supporting enhanced fields.
 */
export interface ThreadActivityUpdate {
  /** Thread identifier (1-based) */
  threadId: number;
  /** Current processing phase */
  phase: ThreadPhase;
  /** Thread status */
  status: "idle" | "working";
  /** Current file being processed (relative path) */
  file?: string;
  /** When this update was emitted (epoch ms) - optional for backward compatibility */
  timestamp?: number;
  /** Is this a heartbeat update (vs state transition) */
  isHeartbeat?: boolean;
  /** Song index for multi-song SIDs */
  songIndex?: number;
  /** Phase duration so far (ms) */
  phaseDurationMs?: number;
}

interface ConcurrentContext {
  threadId: number;
  itemIndex: number;
}

interface RunConcurrentOptions {
  continueOnError?: boolean;
  getGroupKey?: (item: unknown) => string | null | undefined;
}

function resolveThreadCount(requested?: number): number {
  return getRecommendedWorkerCount(requested);
}

function getProcessRssMb(): number {
  try {
    return Math.round(process.memoryUsage().rss / (1024 * 1024));
  } catch {
    return -1;
  }
}

function buildRendererPoolTelemetryRecord(event: RenderPoolLifecycleEvent): Record<string, JsonValue> {
  const record: Record<string, JsonValue> = {
    event: "renderer_pool_event",
    timestamp: new Date().toISOString(),
    type: event.type,
    workerId: event.workerId,
    activeWorkers: event.activeWorkers,
    busyWorkers: event.busyWorkers,
    queueDepth: event.queueDepth,
    jobsCompleted: event.jobsCompleted,
    totalRecycles: event.totalRecycles,
  };

  if (event.sidFile) {
    record.sidFile = event.sidFile;
  }
  if (event.reason) {
    record.reason = event.reason;
  }
  if (event.summary) {
    record.summary = {
      collectedSamples: event.summary.collectedSamples,
      targetSamples: event.summary.targetSamples,
      percentComplete: event.summary.percentComplete,
      elapsedMs: event.summary.elapsedMs,
      sampleRate: event.summary.sampleRate,
      channels: event.summary.channels,
      truncated: event.summary.truncated,
      stopReason: event.summary.stopReason,
    } as JsonValue;
  }

  return record;
}

function logRendererPoolEvent(event: RenderPoolLifecycleEvent): void {
  const message = `renderer-pool type=${event.type} worker=${event.workerId} active=${event.activeWorkers} busy=${event.busyWorkers} queue=${event.queueDepth} completed=${event.jobsCompleted} recycles=${event.totalRecycles}`;
  if (event.type === "worker_fault" || event.type === "job_failed") {
    classifyLogger.warn(event.reason ? `${message} reason=${event.reason}` : message);
    return;
  }

  if (event.type === "worker_spawned" || event.type === "worker_recycled") {
    classifyLogger.info(event.reason ? `${message} reason=${event.reason}` : message);
  }
}

function createObservedRendererPool(
  size: number,
  emitEvent?: (event: RenderPoolLifecycleEvent) => void,
): WasmRendererPool {
  return new WasmRendererPool(size, {
    onEvent: (event) => {
      logRendererPoolEvent(event);
      emitEvent?.(event);
    },
  });
}

type ClassificationRenderProfile = "full" | "reduced-duration" | "low-sample-rate" | "minimal-snippet";

interface ClassificationRenderAttempt {
  profile: ClassificationRenderProfile;
  maxRenderSeconds: number;
  renderSampleRate: number;
  maxRenderWallTimeMs: number;
}

interface ClassificationRenderResult {
  profile: ClassificationRenderProfile;
  summary: RenderExecutionSummary | null;
  degraded: boolean;
  errors: string[];
  renderSampleRate: number;
}

function computeRenderWallTimeBudgetMs(maxRenderSeconds: number, renderSampleRate: number): number {
  const boundedSeconds = Math.max(1, maxRenderSeconds);
  const sampleRateScale = Math.max(0.25, renderSampleRate / FULL_RENDER_SAMPLE_RATE);
  const realtimeBudgetMs = boundedSeconds * 1000;
  const scaledBudgetMs = realtimeBudgetMs * (1.25 + sampleRateScale);
  return Math.max(
    15_000,
    Math.min(60_000, Math.round(8_000 + scaledBudgetMs))
  );
}

function buildClassificationRenderAttempts(
  maxRenderSeconds: number,
  targetDurationMs?: number
): ClassificationRenderAttempt[] {
  const targetSeconds =
    typeof targetDurationMs === "number" && Number.isFinite(targetDurationMs) && targetDurationMs > 0
      ? Math.max(1, targetDurationMs / 1000)
      : maxRenderSeconds;
  const fullSeconds = Math.max(1, Math.min(maxRenderSeconds, targetSeconds));
  const reducedSeconds = Math.max(10, Math.min(fullSeconds - 2, Math.ceil(fullSeconds * 0.67)));
  const lowSampleSeconds = Math.max(8, Math.min(fullSeconds, 12));
  const minimalSeconds = Math.max(5, Math.min(fullSeconds, 8));

  const attempts: ClassificationRenderAttempt[] = [
    {
      profile: "full",
      maxRenderSeconds: fullSeconds,
      renderSampleRate: FULL_RENDER_SAMPLE_RATE,
      maxRenderWallTimeMs: computeRenderWallTimeBudgetMs(fullSeconds, FULL_RENDER_SAMPLE_RATE),
    },
  ];

  if (reducedSeconds < fullSeconds) {
    attempts.push({
      profile: "reduced-duration",
      maxRenderSeconds: reducedSeconds,
      renderSampleRate: FULL_RENDER_SAMPLE_RATE,
      maxRenderWallTimeMs: computeRenderWallTimeBudgetMs(reducedSeconds, FULL_RENDER_SAMPLE_RATE),
    });
  }

  attempts.push({
    profile: "low-sample-rate",
    maxRenderSeconds: lowSampleSeconds,
    renderSampleRate: LOW_RENDER_SAMPLE_RATE,
    maxRenderWallTimeMs: computeRenderWallTimeBudgetMs(lowSampleSeconds, LOW_RENDER_SAMPLE_RATE),
  });
  attempts.push({
    profile: "minimal-snippet",
    maxRenderSeconds: minimalSeconds,
    renderSampleRate: MINIMAL_RENDER_SAMPLE_RATE,
    maxRenderWallTimeMs: computeRenderWallTimeBudgetMs(minimalSeconds, MINIMAL_RENDER_SAMPLE_RATE),
  });

  const seen = new Set<string>();
  return attempts.filter((attempt) => {
    const key = `${attempt.profile}:${attempt.maxRenderSeconds}:${attempt.renderSampleRate}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

async function clearRenderArtifacts(wavFile: string): Promise<void> {
  await Promise.all([
    rm(wavFile, { force: true }),
    rm(`${wavFile}${WAV_HASH_EXTENSION}`, { force: true }),
    rm(`${wavFile}${SID_TRACE_EXTENSION}`, { force: true }),
    rm(`${wavFile}${WAV_RENDER_SETTINGS_EXTENSION}`, { force: true }),
  ]);
}

async function renderSongWithFallbacks(
  plan: ClassificationPlan,
  baseOptions: Omit<RenderWavOptions, "maxRenderSeconds" | "renderSampleRate" | "maxRenderWallTimeMs" | "renderProfile">,
  invokeRender: (options: RenderWavOptions) => Promise<RenderExecutionSummary | null | void>,
): Promise<ClassificationRenderResult> {
  const attempts = buildClassificationRenderAttempts(
    resolveEffectiveMaxRenderSec(plan.config),
    baseOptions.targetDurationMs,
  );
  const errors: string[] = [];

  for (const attempt of attempts) {
    await clearRenderArtifacts(baseOptions.wavFile);
    try {
      const summary = (await withRetry("building", async () => {
        return await invokeRender({
          ...baseOptions,
          maxRenderSeconds: attempt.maxRenderSeconds,
          renderSampleRate: attempt.renderSampleRate,
          maxRenderWallTimeMs: attempt.maxRenderWallTimeMs,
          renderProfile: attempt.profile,
        });
      })) ?? null;

      await persistRenderedWavMetadata(baseOptions.wavFile, plan.config, attempt.maxRenderSeconds, {
        renderProfile: attempt.profile,
        renderSampleRate: attempt.renderSampleRate,
        truncated: summary?.truncated ?? attempt.profile !== "full",
        fallbackReason: errors.length > 0 ? errors.at(-1) ?? null : null,
      }, {
        renderEngine: baseOptions.renderEngine ?? resolveClassificationPreferredEngine(plan.config),
        traceCaptureEnabled: baseOptions.captureTrace === true,
      });

      return {
        profile: attempt.profile,
        summary,
        degraded: attempt.profile !== "full" || (summary?.truncated ?? false),
        errors,
        renderSampleRate: attempt.renderSampleRate,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${attempt.profile}: ${message}`);
      classifyLogger.warn(
        `Render attempt ${attempt.profile} failed for ${path.basename(baseOptions.sidFile)}: ${message}`
      );
      // Non-recoverable errors (e.g. pool-level job timeout for a hung WASM
      // init routine) will repeat on every fallback profile — short-circuit
      // immediately rather than waiting for each attempt's full timeout.
      if (!isRecoverableError(error)) {
        break;
      }
    }
  }

  await clearRenderArtifacts(baseOptions.wavFile);
  throw new AggregateError(
    errors.map((message) => new Error(message)),
    `Render attempts exhausted for ${baseOptions.sidFile}: ${errors.join(" | ")}`
  );
}

async function runConcurrent<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, context: ConcurrentContext) => Promise<void>,
  options: RunConcurrentOptions = {}
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const pendingIndices = items.map((_, index) => index);
  const activeGroups = new Set<string>();
  const waiters: Array<() => void> = [];
  let failedItems = 0;
  let firstFailure: Error | null = null;

  const resolveGroupKey = (item: T): string | null => {
    const key = options.getGroupKey?.(item);
    return typeof key === "string" && key.length > 0 ? key : null;
  };

  const notifyWaiters = (): void => {
    while (waiters.length > 0) {
      waiters.shift()?.();
    }
  };

  const acquireNextIndex = async (): Promise<{ itemIndex: number; groupKey: string | null } | null> => {
    while (true) {
      if (firstFailure && !options.continueOnError) {
        return null;
      }

      for (let cursor = 0; cursor < pendingIndices.length; cursor += 1) {
        const itemIndex = pendingIndices[cursor];
        const item = items[itemIndex];
        const groupKey = resolveGroupKey(item as T);
        if (groupKey && activeGroups.has(groupKey)) {
          continue;
        }

        pendingIndices.splice(cursor, 1);
        if (groupKey) {
          activeGroups.add(groupKey);
        }
        return { itemIndex, groupKey };
      }

      if (pendingIndices.length === 0) {
        return null;
      }

      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    }
  };

  const runners = Array.from({ length: limit }, async (_, workerIndex) => {
    const threadId = workerIndex + 1;
    // Yield immediately to prevent all workers from grabbing indices synchronously
    await Promise.resolve();

    let itemsProcessed = 0;
    while (true) {
      const nextWork = await acquireNextIndex();
      if (nextWork === null) {
        classifyLogger.debug(
          `Thread ${threadId} finished after processing ${itemsProcessed} items`
        );
        break;
      }
      const { itemIndex, groupKey } = nextWork;
      itemsProcessed++;
      try {
        await worker(items[itemIndex]!, { threadId, itemIndex });
      } catch (error) {
        failedItems++;
        const resolvedError = error instanceof Error ? error : new Error(String(error));
        const msg = resolvedError.message;
        if (!options.continueOnError) {
          if (firstFailure === null) {
            firstFailure = resolvedError;
          }
          classifyLogger.error(
            `[Thread ${threadId}] Item ${itemIndex} failed: ${msg} — stopping remaining work`
          );
          break;
        }
        classifyLogger.error(
          `[Thread ${threadId}] Item ${itemIndex} failed: ${msg} — continuing with next item`
        );
      } finally {
        if (groupKey) {
          activeGroups.delete(groupKey);
        }
        notifyWaiters();
      }
    }
  });

  await Promise.all(runners);

  if (firstFailure) {
    const failure = firstFailure as Error;
    throw new AggregateError(
      [failure],
      `runConcurrent aborted after ${failedItems}/${items.length} failed items: ${failure.message}`
    );
  }

  if (failedItems > 0) {
    classifyLogger.warn(`runConcurrent completed with ${failedItems}/${items.length} failed items`);
  }
}

/**
 * Shared utility to collect SID file metadata and count total songs.
 * This function parses all SID files once and caches the metadata to avoid redundant I/O.
 * Used by buildAudioCache, generateAutoTags, and generateJsonlOutput.
 */
type EngineFactory = () => Promise<SidAudioEngine>;

let parseSidFileImpl: typeof parseSidFile = parseSidFile;

async function collectSidMetadataAndSongCount(
  sidFiles: string[]
): Promise<{ sidMetadataCache: Map<string, SidFileMetadata>; totalSongs: number }> {
  const sidMetadataCache = new Map<string, SidFileMetadata>();
  let totalSongs = 0;

  for (const sidFile of sidFiles) {
    try {
      const fullMetadata = await parseSidFileImpl(sidFile);
      sidMetadataCache.set(sidFile, fullMetadata);
      totalSongs += fullMetadata.songs;
    } catch {
      // If we can't parse the file, assume 1 song
      totalSongs += 1;
    }
  }

  return { sidMetadataCache, totalSongs };
}

function formatSongLabel(
  plan: ClassificationPlan,
  sidFile: string,
  songCount: number,
  songIndex: number
): string {
  const relative = toPosixRelative(path.relative(plan.sidPath, sidFile));
  if (songCount > 1) {
    return `${relative} [${songIndex}]`;
  }
  return relative;
}

export interface ClassifyOptions {
  configPath?: string;
  forceRebuild?: boolean;
}

export interface ClassificationPlan {
  config: SidflowConfig;
  audioCachePath: string;
  tagsPath: string;
  forceRebuild: boolean;
  classificationDepth: number;
  sidPath: string;
}

export async function planClassification(
  options: ClassifyOptions = {}
): Promise<ClassificationPlan> {
  const config = await loadConfig(options.configPath);
  void stringifyDeterministic({});
  return {
    config,
    audioCachePath: config.audioCachePath,
    tagsPath: config.tagsPath,
    forceRebuild: options.forceRebuild ?? false,
    classificationDepth: config.classificationDepth,
    sidPath: config.sidPath
  };
}

const SID_EXTENSION = ".sid";

export type { RenderWavOptions } from "./render/wav-renderer.js";
export {
  RenderOrchestrator,
  type RenderRequest,
  type RenderResult,
  type RenderEngine,
  type RenderFormat,
} from "./render/render-orchestrator.js";

export function resolveWavPath(
  plan: ClassificationPlan,
  sidFile: string,
  songIndex?: number
): string {
  // Handle virtual test paths (e.g., /virtual/test-tone-c4.sid)
  if (sidFile.startsWith("/virtual/") || sidFile.startsWith("virtual/")) {
    const baseName = path.basename(sidFile, path.extname(sidFile));
    const wavName = songIndex !== undefined
      ? `${baseName}-${songIndex}.wav`
      : `${baseName}.wav`;
    return path.join(plan.audioCachePath, "virtual", wavName);
  }

  const relative = path.relative(plan.sidPath, sidFile);
  if (relative.startsWith("..")) {
    throw new Error(`SID file ${sidFile} is not within SID path ${plan.sidPath}`);
  }

  const directory = path.dirname(relative);
  const baseName = path.basename(relative, path.extname(relative));
  const wavName = songIndex !== undefined
    ? `${baseName}-${songIndex}.wav`
    : `${baseName}.wav`;
  return path.join(plan.audioCachePath, directory, wavName);
}

export async function collectSidFiles(root: string): Promise<string[]> {
  if (!(await pathExists(root))) {
    return [];
  }

  const results: string[] = [];

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      if (entry.name.toLowerCase().endsWith(SID_EXTENSION)) {
        results.push(fullPath);
      }
    }
  }

  await walk(root);
  results.sort((a, b) => a.localeCompare(b));
  return results;
}

/**
 * Checks if a SID song is already classified by looking at auto-tags.json.
 * This does NOT rely on WAV files existing (they may have been cleaned up).
 * 
 * @param plan - Classification plan containing paths and config
 * @param sidFile - Absolute path to the SID file
 * @param songIndex - Optional song index for multi-song SID files (1-based)
 * @returns true if the song has existing classification ratings
 */
export async function isAlreadyClassified(
  plan: ClassificationPlan,
  sidFile: string,
  songIndex?: number
): Promise<boolean> {
  const relativePath = resolveRelativeSidPath(plan.sidPath, sidFile);
  const autoTagsFile = resolveAutoTagFilePath(
    plan.tagsPath,
    relativePath,
    plan.classificationDepth
  );
  
  if (!(await pathExists(autoTagsFile))) {
    return false;
  }
  
  try {
    const content = await readFile(autoTagsFile, "utf8");
    const tags = JSON.parse(content) as Record<string, unknown>;
    
    const baseKey = toPosixRelative(resolveAutoTagKey(relativePath, plan.classificationDepth));
    const key = songIndex !== undefined ? `${baseKey}:${songIndex}` : baseKey;
    
    // Check if the key exists in the auto-tags
    if (key in tags) {
      const entry = tags[key] as Record<string, unknown>;
      // Verify it has at least one rating dimension
      return entry && (typeof entry.e === "number" || typeof entry.m === "number" || typeof entry.c === "number");
    }
    
    return false;
  } catch (error) {
    classifyLogger.warn(`Error reading auto-tags for ${relativePath}: ${(error as Error).message}`);
    return false;
  }
}

/**
 * Deletes all audio files (WAV, FLAC, M4A) and their hash files from the WAV cache directory.
 * Used for force rebuild to start with a clean slate.
 */
export async function cleanAudioCache(audioCachePath: string): Promise<number> {
  if (!(await pathExists(audioCachePath))) {
    return 0;
  }

  const audioExtensions = [".wav", ".flac", ".m4a", WAV_HASH_EXTENSION, WAV_RENDER_SETTINGS_EXTENSION, SID_TRACE_EXTENSION];
  let deletedCount = 0;

  async function cleanDir(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await cleanDir(fullPath);
        continue;
      }
      if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (audioExtensions.includes(ext)) {
          try {
            await rm(fullPath, { force: true });
            deletedCount += 1;
          } catch (error) {
            classifyLogger.warn(`Failed to delete ${fullPath}: ${(error as Error).message}`);
          }
        }
      }
    }
  }

  await cleanDir(audioCachePath);
  return deletedCount;
}

export async function needsWavRefresh(
  sidFile: string,
  wavFile: string,
  forceRebuild: boolean,
  configOverride?: SidflowConfig
): Promise<boolean> {
  if (forceRebuild) {
    return true;
  }

  if (!(await pathExists(wavFile))) {
    return true;
  }

  // The cached WAV is sliced in-place according to representative-window settings.
  // If these settings change, the cache is no longer comparable/reproducible.
  try {
    const config = configOverride ?? (await loadConfig(process.env.SIDFLOW_CONFIG));
    const selectedEngine = resolveClassificationPreferredEngine(config);
    const desired: WavRenderSettingsSidecar = {
      v: 4,
      maxRenderSec: resolveEffectiveMaxRenderSec(config),
      introSkipSec: resolveIntroSkipSec(config),
      maxClassifySec: resolveMaxClassifySec(config),
      sourceOffsetSec: 0,
      renderEngine: selectedEngine,
      sidEngine: selectedEngine === "wasm" ? resolveClassifyEngine() : null,
      traceCaptureEnabled: selectedEngine === "wasm",
      traceSidecarVersion: selectedEngine === "wasm" ? SID_TRACE_SIDECAR_VERSION : null,
    };
    const existing = await readWavRenderSettingsSidecar(wavFile);
    if (!existing) {
      return true;
    }
    if (
      existing.maxRenderSec !== desired.maxRenderSec ||
      existing.introSkipSec !== desired.introSkipSec ||
      existing.maxClassifySec !== desired.maxClassifySec ||
      existing.renderEngine !== desired.renderEngine ||
      existing.sidEngine !== desired.sidEngine ||
      existing.traceCaptureEnabled !== desired.traceCaptureEnabled ||
      existing.traceSidecarVersion !== desired.traceSidecarVersion
    ) {
      return true;
    }

    if (selectedEngine === "wasm" && (await readSidTraceSidecar(wavFile)) === null) {
      return true;
    }
  } catch {
    // If config is unavailable, fall back to legacy SID-hash behavior.
  }

  const [sidStats, wavStats] = await Promise.all([stat(sidFile), stat(wavFile)]);

  // If SID file is older than WAV, no refresh needed
  if (sidStats.mtimeMs <= wavStats.mtimeMs) {
    // Ensure the cache hash sidecar exists even for WAVs produced by renderers
    // that don't write it (e.g. sidplayfp-cli). This keeps the cache invariant
    // stable and enables hash-based refresh decisions when timestamps change.
    const hashFile = `${wavFile}${WAV_HASH_EXTENSION}`;
    if (!(await pathExists(hashFile))) {
      try {
        const hash = await computeFileHash(sidFile);
        await writeFile(hashFile, hash, "utf8");
      } catch {
        // Best-effort only.
      }
    }
    return false;
  }

  // Timestamp changed - check if content actually changed by comparing hashes
  // Store hash in a sidecar file to avoid re-computing on every check
  const hashFile = `${wavFile}${WAV_HASH_EXTENSION}`;
  if (await pathExists(hashFile)) {
    try {
      const storedHash = await readFile(hashFile, "utf8");
      const currentHash = await computeFileHash(sidFile);
      return storedHash.trim() !== currentHash.trim();
    } catch {
      // If hash file is corrupted, rebuild
      return true;
    }
  }

  // No hash file exists, need to rebuild
  return true;
}

export type RenderWav = (options: RenderWavOptions) => Promise<void>;

/**
 * Default WAV renderer with multi-format audio encoding support.
 * - Respects config.render.defaultFormats for WAV/FLAC/M4A
 * - Uses RenderOrchestrator for audio encoding (ffmpeg-based)
 * - Falls back to WASM-only if audio encoding unavailable
 * 
 * Note: Multi-format with WASM engine requires sidplayfp-cli engine preference.
 * WASM multi-format is planned for future (status: future in render matrix).
 */
export const defaultRenderWav: RenderWav = async (options) => {
  const config = await loadConfig(process.env.SIDFLOW_CONFIG);
  const preferredEngines = (config.render?.preferredEngines as RenderEngine[]) ?? ['wasm'];
  const defaultFormats = (config.render?.defaultFormats ?? ['wav']) as RenderFormat[];
  const selectedEngine = options.renderEngine ?? resolveClassificationPreferredEngine(config, { warnOnDegraded: true });
  const maxClassifySeconds =
    typeof config.maxClassifySec === 'number' && Number.isFinite(config.maxClassifySec) && config.maxClassifySec > 0
      ? config.maxClassifySec
      : DEFAULT_ANALYSIS_WINDOW_SEC;
  const introSkipSeconds =
    typeof config.introSkipSec === 'number' && Number.isFinite(config.introSkipSec) && config.introSkipSec > 0
      ? config.introSkipSec
      : DEFAULT_ANALYSIS_SKIP_SEC;
  
  // Check if we need multi-format rendering
  const needsMultiFormat = defaultFormats.length > 1 || 
    (defaultFormats.length === 1 && defaultFormats[0] !== 'wav');

  const renderWithSidplayfpCli = async (): Promise<void> => {
    const outputDir = path.dirname(options.wavFile);
    await ensureDir(outputDir);

    if (needsMultiFormat) {
      const audioEncoderConfig = config.render?.audioEncoder;
      const orchestrator = new RenderOrchestrator({
        sidplayfpCliPath: config.sidplayPath,
        hvscRoot: config.sidPath,
        m4aBitrate: config.render?.m4aBitrate,
        flacCompressionLevel: config.render?.flacCompressionLevel,
        audioEncoderImplementation: audioEncoderConfig?.implementation,
        ffmpegWasmOptions: audioEncoderConfig?.wasm,
      });

      await orchestrator.render({
        sidPath: options.sidFile,
        outputDir,
        engine: 'sidplayfp-cli',
        formats: defaultFormats,
        songIndex: options.songIndex,
        maxRenderSeconds: options.maxRenderSeconds,
        maxClassifySeconds,
        introSkipSeconds,
        targetDurationMs: options.targetDurationMs,
      });
    } else {
      const orchestrator = new RenderOrchestrator({
        sidplayfpCliPath: config.sidplayPath,
        hvscRoot: config.sidPath,
      });

      await orchestrator.render({
        sidPath: options.sidFile,
        outputDir,
        engine: 'sidplayfp-cli',
        formats: ['wav'],
        songIndex: options.songIndex,
        maxRenderSeconds: options.maxRenderSeconds,
        maxClassifySeconds,
        introSkipSeconds,
        targetDurationMs: options.targetDurationMs,
      });
    }

    const baseName = path.basename(options.sidFile, '.sid');
    const trackSuffix = options.songIndex !== undefined ? `-${options.songIndex}` : '';
    const chip = config.render?.defaultChip ?? '6581';
    const renderedFile = path.join(outputDir, `${baseName}${trackSuffix}-sidplayfp-cli-${chip}.wav`);
    const renderedSettings = await readWavRenderSettingsSidecar(renderedFile);
    if (renderedFile !== options.wavFile) {
      const fs = await import('node:fs/promises');
      await fs.rename(renderedFile, options.wavFile);
    }

    const hashFile = `${options.wavFile}${WAV_HASH_EXTENSION}`;
    try {
      const hash = await computeFileHash(options.sidFile);
      await writeFile(hashFile, hash, 'utf8');
    } catch {
      // Best-effort only.
    }

    await writeWavRenderSettingsSidecar(options.wavFile, {
      maxRenderSec:
        typeof options.maxRenderSeconds === 'number' && Number.isFinite(options.maxRenderSeconds)
          ? options.maxRenderSeconds
          : resolveEffectiveMaxRenderSec(config),
      introSkipSec: introSkipSeconds,
      maxClassifySec: maxClassifySeconds,
      sourceOffsetSec: renderedSettings?.sourceOffsetSec ?? 0,
      renderEngine: 'sidplayfp-cli',
      sidEngine: null,
      traceCaptureEnabled: false,
      traceSidecarVersion: null,
    });
  };

  if (selectedEngine === 'sidplayfp-cli') {
    await renderWithSidplayfpCli();
  } else {
    if (selectedEngine !== 'wasm') {
      throw new Error(
        `Classification render engine "${selectedEngine}" is not supported by defaultRenderWav. Use "wasm" or "sidplayfp-cli", or inject a custom render implementation.`
      );
    }

    // Use the WASM engine directly for WAV-only (no multi-format support yet)
    // Multi-format with WASM is marked as 'future' in render matrix
    try {
      const engine = await createEngine();
      await renderWavWithEngine(engine, options);

      // WASM can emit a short leading silent segment; trim a small prefix.
      let sourceOffsetSec = 0;
      const leadingTrim = await trimLeadingSilenceWavFile(options.wavFile, { maxTrimSeconds: 2, threshold: 1e-4 });
      sourceOffsetSec += leadingTrim.startSec;

      if (
        typeof options.maxRenderSeconds === "number" &&
        Number.isFinite(options.maxRenderSeconds) &&
        options.maxRenderSeconds > 0 &&
        typeof maxClassifySeconds === "number" &&
        Number.isFinite(maxClassifySeconds) &&
        maxClassifySeconds > 0
      ) {
        const representativeSlice = await sliceWavFileToRepresentativeStart(options.wavFile, {
          maxWindowSeconds: maxClassifySeconds,
          introSkipSec: introSkipSeconds,
        });
        sourceOffsetSec += representativeSlice.startSec;
        const postSliceTrim = await trimLeadingSilenceWavFile(options.wavFile, { maxTrimSeconds: 2, threshold: 1e-4 });
        sourceOffsetSec += postSliceTrim.startSec;
      }

      await writeWavRenderSettingsSidecar(options.wavFile, {
        maxRenderSec:
          typeof options.maxRenderSeconds === "number" && Number.isFinite(options.maxRenderSeconds)
            ? options.maxRenderSeconds
            : resolveEffectiveMaxRenderSec(config),
        introSkipSec: introSkipSeconds,
        maxClassifySec: maxClassifySeconds,
        sourceOffsetSec,
        renderEngine: 'wasm',
        sidEngine: resolveClassifyEngine(),
        traceCaptureEnabled: options.captureTrace === true,
        traceSidecarVersion: options.captureTrace === true ? SID_TRACE_SIDECAR_VERSION : null,
      });
      
      // TODO: When WASM multi-format is implemented (render matrix status: mvp),
      // add audio encoding here for defaultFormats containing flac/m4a
    } catch (error) {
      if (options.renderEngine) {
        throw error;
      }

      const fallbackEngine = resolveClassificationFallbackEngine(config);
      if (fallbackEngine !== 'sidplayfp-cli') {
        throw error;
      }

      classifyLogger.warn(
        `WASM classification render failed for ${path.basename(options.sidFile)}; falling back to sidplayfp-cli because render.allowDegradedSidplayfpCli=true. SID trace sidecars and SID-native features will be unavailable.`
      );
      await renderWithSidplayfpCli();
    }
  }
};

export interface AudioCacheProgress {
  phase: "analyzing" | "building";
  totalFiles: number;
  processedFiles: number;
  renderedFiles: number;
  skippedFiles: number;
  percentComplete: number;
  elapsedMs: number;
  currentFile?: string;
}

export type ProgressCallback = (progress: AudioCacheProgress) => void;

export interface BuildAudioCacheOptions {
  render?: RenderWav;
  forceRebuild?: boolean;
  onProgress?: ProgressCallback;
  onThreadUpdate?: (update: ThreadActivityUpdate) => void;
  threads?: number;
}

export interface PerformanceMetrics {
  startTime: number;
  endTime: number;
  durationMs: number;
}

export interface BuildAudioCacheMetrics extends PerformanceMetrics {
  totalFiles: number;
  rendered: number;
  skipped: number;
  degradedRendered: number;
  metadataOnlyRendered: number;
  cacheHitRate: number;
}

export interface BuildAudioCacheResult {
  rendered: string[];
  skipped: string[];
  metrics: BuildAudioCacheMetrics;
}

export async function buildAudioCache(
  plan: ClassificationPlan,
  options: BuildAudioCacheOptions = {}
): Promise<BuildAudioCacheResult> {
  const startTime = Date.now();
  resolveClassificationPreferredEngine(plan.config, { warnOnDegraded: true });
  const shouldForce = options.forceRebuild ?? plan.forceRebuild;
  
  // If force rebuild is requested, delete all existing audio files first
  if (shouldForce) {
    classifyLogger.info("Force rebuild requested - cleaning audio cache...");
    const deletedCount = await cleanAudioCache(plan.audioCachePath);
    classifyLogger.info(`Deleted ${deletedCount} audio files from cache`);
  }
  
  const sidFiles = await collectSidFiles(plan.sidPath);
  classifyLogger.debug(
    `collectSidFiles found ${sidFiles.length} SID files in ${plan.sidPath}`
  );
  const rendered: string[] = [];
  const skipped: string[] = [];
  let degradedRendered = 0;
  let metadataOnlyRendered = 0;
  const render = options.render ?? defaultRenderWav;
  const onProgress = options.onProgress;
  const onThreadUpdate = options.onThreadUpdate;
  const songlengthPromises = new Map<string, Promise<number[] | undefined>>();
  const playlistDirs = new Set<string>();

  const getSongDurations = (sidFile: string): Promise<number[] | undefined> => {
    const existing = songlengthPromises.get(sidFile);
    if (existing) {
      return existing;
    }
    const pending = lookupSongDurationsMs(sidFile, plan.sidPath).catch((error) => {
      classifyLogger.warn(
        `Failed to resolve song length for ${path.relative(plan.sidPath, sidFile)}: ${(error as Error).message}`
      );
      return undefined;
    });
    songlengthPromises.set(sidFile, pending);
    return pending;
  };

  let songlengthDebugCount = 0;

  // Collect SID metadata and count total songs using shared utility
  const { sidMetadataCache, totalSongs } = await collectSidMetadataAndSongCount(sidFiles);
  const totalFiles = totalSongs;

  // Analysis phase: determine which files need rendering
  if (onProgress && totalFiles > 0) {
    onProgress({
      phase: "analyzing",
      totalFiles,
      processedFiles: 0,
      renderedFiles: 0,
      skippedFiles: 0,
      percentComplete: 0,
      elapsedMs: Date.now() - startTime
    });
  }

  interface SongToRender {
    sidFile: string;
    songIndex: number;
    wavFile: string;
    songCount: number;
  }

  const songsToRender: SongToRender[] = [];
  const songsToSkip: SongToRender[] = [];
  let analyzedSongs = 0;
  let debugLogCount = 0;

  const analysisConcurrency = resolveThreadCount(options.threads ?? plan.config.threads);
  await runConcurrent(
    sidFiles,
    analysisConcurrency,
    async (sidFile, context) => {
      const metadata = sidMetadataCache.get(sidFile);
      const songCount = metadata?.songs ?? 1;

      for (let songIndex = 1; songIndex <= songCount; songIndex++) {
        const wavFile = resolveWavPath(plan, sidFile, songCount > 1 ? songIndex : undefined);
        const songLabel = formatSongLabel(plan, sidFile, songCount, songIndex);
        onThreadUpdate?.({
          threadId: context.threadId,
          phase: "analyzing",
          status: "working",
          file: songLabel
        });

        const needsRefresh = await needsWavRefresh(sidFile, wavFile, shouldForce, plan.config);
        if (debugLogCount < 5) {
          classifyLogger.debug(
            `needsWavRefresh(${songLabel}): ${needsRefresh}, wavFile: ${wavFile}`
          );
          debugLogCount++;
        }

        if (needsRefresh) {
          songsToRender.push({ sidFile, songIndex, wavFile, songCount });
        } else {
          songsToSkip.push({ sidFile, songIndex, wavFile, songCount });
          skipped.push(wavFile);
        }

        analyzedSongs += 1;

        if (
          onProgress &&
          (analyzedSongs % ANALYSIS_PROGRESS_INTERVAL === 0 || analyzedSongs === totalFiles)
        ) {
          onProgress({
            phase: "analyzing",
            totalFiles,
            processedFiles: analyzedSongs,
            renderedFiles: 0,
            skippedFiles: songsToSkip.length,
            percentComplete: totalFiles === 0 ? 100 : (analyzedSongs / totalFiles) * 100,
            elapsedMs: Date.now() - startTime,
            currentFile: songLabel
          });
        }
      }

      // Don't report idle status - threads will immediately start building phase
      // Reporting idle causes UI to show "waiting for work" during phase transition
    }
  );
  classifyLogger.debug(
    `Analysis complete: ${songsToRender.length} songs to render, ${songsToSkip.length} to skip`
  );

  // Building phase: render WAV files for each song
  const buildConcurrency = resolveThreadCount(options.threads ?? plan.config.threads);
  classifyLogger.debug(`Starting building phase with ${buildConcurrency} threads`);
  
  // Only use WasmRendererPool if using default render AND first preferred engine is WASM,
  // and only when there is actual render work to do (workers are expensive and can fail fast
  // in non-rendering runs).
  const shouldUsePool = render === defaultRenderWav && resolveClassificationPreferredEngine(plan.config) === 'wasm';
  const rendererPool = shouldUsePool && songsToRender.length > 0 ? createObservedRendererPool(buildConcurrency) : null;

  const emitBuildProgress = (currentFile?: string): void => {
    if (!onProgress) {
      return;
    }
    const processed = skipped.length + rendered.length;
    onProgress({
      phase: "building",
      totalFiles,
      processedFiles: processed,
      renderedFiles: rendered.length,
      skippedFiles: skipped.length,
      percentComplete: totalFiles === 0 ? 100 : (processed / totalFiles) * 100,
      elapsedMs: Date.now() - startTime,
      currentFile,
    });
  };

  try {
    classifyLogger.debug(
      `About to call runConcurrent for building with ${songsToRender.length} songs`
    );
    await runConcurrent(
      songsToRender,
      buildConcurrency,
      async ({ sidFile, songIndex, wavFile, songCount }, context) => {
        const songLabel = formatSongLabel(plan, sidFile, songCount, songIndex);

        const wavDir = path.dirname(wavFile);
        playlistDirs.add(wavDir);
        if (rendered.length < 3) {
          classifyLogger.debug(
            `Thread ${context.threadId} starting to render: ${wavFile}`
          );
        }
        const phaseStartedAt = Date.now();
        onThreadUpdate?.({
          threadId: context.threadId,
          phase: "building",
          status: "working",
          file: songLabel,
          timestamp: phaseStartedAt,
          songIndex: songCount > 1 ? songIndex : undefined,
        });

        // Start heartbeat to prevent thread from appearing stale during long renders
        const heartbeatInterval = setInterval(() => {
          const now = Date.now();
          onThreadUpdate?.({
            threadId: context.threadId,
            phase: "building",
            status: "working",
            file: songLabel,
            timestamp: now,
            isHeartbeat: true,
            phaseDurationMs: now - phaseStartedAt,
          });
        }, HEARTBEAT_INTERVAL_MS);

        const maxRenderMs = getMaxClassificationRenderMs(plan.config);
        const effectiveMaxRenderSeconds = maxRenderMs / 1000;
        let targetDurationMs: number | undefined;
        try {
          const durations = await getSongDurations(sidFile);
          if (durations && durations.length > 0) {
            const index = Math.min(Math.max(songIndex - 1, 0), durations.length - 1);
            const hvscDuration = durations[index];
            // Cap at maxRenderMs for cache creation efficiency
            targetDurationMs = hvscDuration !== undefined 
              ? Math.min(hvscDuration, maxRenderMs)
              : maxRenderMs;
            if (targetDurationMs !== undefined && songlengthDebugCount < 5) {
              classifyLogger.debug(
                `Resolved HVSC duration ${hvscDuration}ms, capped to ${targetDurationMs}ms for ${songLabel}`
              );
              songlengthDebugCount += 1;
            }
          } else {
            // No HVSC duration available, use max render duration
            targetDurationMs = maxRenderMs;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          classifyLogger.warn(`Unable to resolve song length for ${songLabel}: ${message}`);
          targetDurationMs = maxRenderMs;
        }

        const renderOptions = {
          sidFile,
          wavFile,
          songIndex: songCount > 1 ? songIndex : undefined,
          targetDurationMs,
          // Capture SID register-write trace during WAV rendering so the
          // tagging phase can reuse it without a redundant second render pass.
          captureTrace: true,
          traceClock: sidMetadataCache.get(sidFile)?.clock,
          // Window scaled to the tune. A fixed 15s skip lands past the end of a short
          // subsong, which is how 18.66% of the corpus came to be described by a window
          // containing no music. Recorded in the sidecar so the consumer uses the same
          // window the renderer did rather than re-deriving it.
          ...(() => {
            const window = resolveAnalysisWindow(
              typeof targetDurationMs === "number" && targetDurationMs > 0 ? targetDurationMs / 1000 : undefined,
              resolveIntroSkipSec(plan.config),
              resolveMaxClassifySec(plan.config),
            );
            return { traceIntroSkipSec: window.skipSeconds, traceAnalysisSec: window.analysisSeconds };
          })(),
        };
        let renderResult: ClassificationRenderResult | null = null;

        try {
          renderResult = await renderSongWithFallbacks(
            plan,
            renderOptions,
            async (attemptOptions) => {
              if (rendererPool) {
                return await rendererPool.render(attemptOptions);
              }
              return await render(attemptOptions);
            }
          );
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          throw new Error(`Render fallback ladder failed for ${songLabel}: ${errorMessage}`);
        } finally {
          clearInterval(heartbeatInterval);
        }

        if (
          renderResult &&
          typeof targetDurationMs === "number" &&
          Number.isFinite(targetDurationMs) &&
          targetDurationMs > 0
        ) {
          try {
            await truncateWavFileToDurationMs(wavFile, targetDurationMs);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            classifyLogger.debug(`Unable to truncate rendered WAV for ${songLabel}: ${message}`);
          }
        }

        if (renderResult === null) {
          throw new Error(`Render fallback ladder returned no result for ${songLabel}`);
        }

        rendered.push(wavFile);
        if (renderResult.degraded) {
          degradedRendered += 1;
        }
        if (rendered.length <= 3) {
          classifyLogger.debug(
            `Thread ${context.threadId} rendered ${songLabel} with profile ${renderResult.profile}`
          );
        }

        await updateDirectoryPlaylist(wavDir, { playlistName: "playlist.m3u8" });

        emitBuildProgress(songLabel);

        onThreadUpdate?.({
          threadId: context.threadId,
          phase: "building",
          status: "idle"
        });
      },
      {
        continueOnError: true,
        getGroupKey: (item) => (item as SongToRender).sidFile,
      }
    );
  } finally {
    if (rendererPool) {
      await rendererPool.destroy();
    }
  }

  for (const dir of playlistDirs) {
    await updateDirectoryPlaylist(dir, { playlistName: "playlist.m3u8" });
  }

  const endTime = Date.now();
  const cacheHitRate = totalFiles > 0 ? skipped.length / totalFiles : 0;

  const metrics: BuildAudioCacheMetrics = {
    startTime,
    endTime,
    durationMs: endTime - startTime,
    totalFiles,
    rendered: rendered.length,
    skipped: skipped.length,
    degradedRendered,
    metadataOnlyRendered,
    cacheHitRate
  };

  return { rendered, skipped, metrics };
}

const RATING_DIMENSIONS = ["e", "m", "c"] as const;

export interface SidMetadata {
  title?: string;
  author?: string;
  released?: string;
}

export interface ExtractMetadataOptions {
  sidFile: string;
  relativePath: string;
}

export type ExtractMetadata = (options: ExtractMetadataOptions) => Promise<SidMetadata>;

function metadataFromTuneInfo(info: SidTuneInfo | null): SidMetadata | null {
  if (!info) {
    return null;
  }
  // PSID/RSID carry exactly three: title, author, released. They are fixed-width
  // fields, so a tune that leaves one blank still occupies its slot.
  const [title, author, released] = (info.infoStrings ?? []).map((value) =>
    value.trim().length > 0 ? value.trim() : undefined
  );
  if (!title && !author && !released) {
    return null;
  }
  return { title, author, released };
}

export const defaultExtractMetadata: ExtractMetadata = async ({ sidFile, relativePath }) => {
  try {
    // Try to parse SID file directly for complete metadata
    const fullMetadata = await parseSidFileImpl(sidFile);
    return {
      title: fullMetadata.title,
      author: fullMetadata.author,
      released: fullMetadata.released
    };
  } catch (parseError) {
    // Fall back to WASM tune info parsing
    try {
      const engine = await createEngine();
      const sidBuffer = new Uint8Array(await readFile(sidFile));
      await engine.loadSidBuffer(withReachableStart(sidBuffer));
      const info = metadataFromTuneInfo(engine.getTuneInfo());
      if (info) {
        return info;
      }
      return fallbackMetadataFromPath(relativePath, parseError);
    } catch (error) {
      return fallbackMetadataFromPath(relativePath, error);
    }
  }
};

const METADATA_FIELD_MAP = new Map<string, keyof SidMetadata>([
  ["title", "title"],
  ["author", "author"],
  ["released", "released"]
]);

export function parseSidMetadataOutput(output: string): SidMetadata {
  const metadata: SidMetadata = {};
  const lines = output.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) {
      continue;
    }
    const match = trimmed.match(/^\|\s*(Title|Author|Released)\s*:\s*(.*?)\s*\|?$/i);
    if (!match) {
      continue;
    }
    const [, field, rawValue] = match;
    const value = rawValue.trim();
    if (!value) {
      continue;
    }
    const key = METADATA_FIELD_MAP.get(field.toLowerCase());
    if (key) {
      metadata[key] = value;
    }
  }
  return metadata;
}

export function fallbackMetadataFromPath(relativePath: string, _error?: unknown): SidMetadata {
  const segments = toPosixRelative(relativePath).split("/").filter(Boolean);
  const lastSegment = segments.at(-1) ?? "";
  const baseName = lastSegment.replace(/\.sid$/i, "");
  const title = baseName.replace(/[_\-]+/g, " ").trim();
  const author = segments.length >= 2 ? segments.at(-2) : undefined;
  return {
    title: title || undefined,
    author: author ? author.replace(/[_\-]+/g, " ").trim() || undefined : undefined
  };
}

type PartialTagRatings = Partial<TagRatings>;

interface ManualTagRecord {
  ratings: PartialTagRatings;
  timestamp?: string;
  source: string;
}

async function loadManualTagRecord(
  sidPath: string,
  tagsPath: string,
  sidFile: string
): Promise<ManualTagRecord | null> {
  const tagPath = resolveManualTagPath(sidPath, tagsPath, sidFile);
  if (!(await pathExists(tagPath))) {
    return null;
  }

  let fileContents: string;
  try {
    fileContents = await readFile(tagPath, "utf8");
  } catch (error) {
    throw new Error(`Unable to read manual tag at ${tagPath}`, { cause: error as Error });
  }

  let data: unknown;
  try {
    data = JSON.parse(fileContents);
  } catch (error) {
    throw new Error(`Invalid JSON in manual tag at ${tagPath}`, { cause: error as Error });
  }

  if (!data || typeof data !== "object") {
    throw new Error(`Manual tag at ${tagPath} must be a JSON object`);
  }

  const record = data as Record<string, unknown>;
  const ratings: PartialTagRatings = {};
  for (const dimension of RATING_DIMENSIONS) {
    const raw = record[dimension];
    if (typeof raw === "number" && !Number.isNaN(raw)) {
      ratings[dimension] = clampRating(raw);
    }
  }

  // Also load preference rating if present (not predicted by classifier)
  const pRaw = record.p;
  if (typeof pRaw === "number" && !Number.isNaN(pRaw)) {
    ratings.p = clampRating(pRaw);
  }

  const timestamp = typeof record.timestamp === "string" ? record.timestamp : undefined;
  const source = typeof record.source === "string" ? record.source : "manual";

  return { ratings, timestamp, source };
}

function hasMissingDimensions(ratings: PartialTagRatings): boolean {
  return RATING_DIMENSIONS.some((dimension) => ratings[dimension] === undefined);
}

type ClassificationSource = "manual" | "auto" | "mixed";

interface AutoTagEntry extends TagRatings {
  source: ClassificationSource;
}

function combineRatings(
  manual: PartialTagRatings | null,
  auto: TagRatings | null
): { ratings: TagRatings; source: ClassificationSource } {
  const ratings: TagRatings = { ...DEFAULT_RATINGS };
  let manualCount = 0;
  let autoCount = 0;

  for (const dimension of RATING_DIMENSIONS) {
    if (manual && manual[dimension] !== undefined) {
      ratings[dimension] = clampRating(manual[dimension] as number);
      manualCount += 1;
      continue;
    }

    if (auto && auto[dimension] !== undefined) {
      ratings[dimension] = clampRating(auto[dimension]);
      autoCount += 1;
      continue;
    }

    const defaultValue = DEFAULT_RATINGS[dimension];
    if (defaultValue !== undefined) {
      ratings[dimension] = defaultValue;
    }
  }

  // Preserve manual preference rating if present (not predicted by classifier)
  if (manual && manual.p !== undefined) {
    ratings.p = clampRating(manual.p);
  }

  if (manualCount === 0 && autoCount > 0) {
    return { ratings, source: "auto" };
  }
  if (manualCount > 0 && autoCount > 0) {
    return { ratings, source: "mixed" };
  }
  return { ratings, source: "manual" };
}

/**
 * Audio feature vector with numeric features and string metadata.
 * Compatible with AudioFeatures in @sidflow/common.
 */
export interface FeatureVector {
  [feature: string]: number | string | undefined;
}

export interface ExtractFeaturesOptions {
  wavFile: string;
  sidFile: string;
  songIndex?: number;
  songCount?: number;
}

export type FeatureExtractor = (options: ExtractFeaturesOptions) => Promise<FeatureVector>;

export interface PredictRatingsOptions {
  features: FeatureVector;
  sidFile: string;
  relativePath: string;
  metadata: SidMetadata;
}

export type PredictRatings = (options: PredictRatingsOptions) => Promise<TagRatings>;

/**
 * Default WAV feature extractor uses Essentia.js with automatic fallback to heuristic features.
 * This enables advanced audio analysis by default while maintaining robustness.
 */
export const defaultFeatureExtractor: FeatureExtractor = essentiaFeatureExtractor;

export const defaultSidNativeFeatureExtractor: FeatureExtractor = createSidNativeFeatureExtractor();

/**
 * Default rating predictor uses fast, deterministic heuristic algorithm.
 * No ML training required - generates stable ratings from file metadata.
 * Implemented as lazy evaluation to avoid initialization order issues.
 */
export const defaultPredictRatings: PredictRatings = async (options) => {
  // Lazy evaluation - calls the actual implementation defined later in the file
  return heuristicPredictRatings(options);
};

function metadataToJson(metadata: SidMetadata): Record<string, JsonValue> {
  const record: Record<string, JsonValue> = {};
  if (metadata.title) {
    record.title = metadata.title;
  }
  if (metadata.author) {
    record.author = metadata.author;
  }
  if (metadata.released) {
    record.released = metadata.released;
  }
  return record;
}

async function writeMetadataRecord(
  plan: ClassificationPlan,
  sidFile: string,
  metadata: SidMetadata,
  cachedFullMetadata?: SidFileMetadata
): Promise<string> {
  const metadataPath = resolveMetadataPath(plan.sidPath, plan.tagsPath, sidFile);
  await ensureDir(path.dirname(metadataPath));

  // Build metadata object with simple fields
  const metadataJson = metadataToJson(metadata);

  // Use cached metadata if available, otherwise try to parse
  if (cachedFullMetadata) {
    const fullJson = sidMetadataToJson(cachedFullMetadata);
    // Merge full metadata with the simple metadata (simple metadata takes precedence for basic fields)
    Object.assign(metadataJson, fullJson, {
      title: metadata.title || cachedFullMetadata.title,
      author: metadata.author || cachedFullMetadata.author,
      released: metadata.released || cachedFullMetadata.released
    });
  } else {
    // Fallback: try to parse if no cache provided (backward compatibility)
    try {
      const fullMetadata = await parseSidFileImpl(sidFile);
      const fullJson = sidMetadataToJson(fullMetadata);
      Object.assign(metadataJson, fullJson, {
        title: metadata.title || fullMetadata.title,
        author: metadata.author || fullMetadata.author,
        released: metadata.released || fullMetadata.released
      });
    } catch {
      // If we can't parse the SID file, just use the simple metadata
    }
  }

  await writeFile(metadataPath, stringifyDeterministic(metadataJson));
  return metadataPath;
}

export interface AutoTagProgress {
  phase: "metadata" | "tagging" | "rating-model" | "finalizing" | "jsonl";
  totalFiles: number;
  processedFiles: number;
  /** Number of files that required WAV rendering (not cached) */
  renderedFiles: number;
  /** Number of files that used cached WAV files */
  cachedFiles: number;
  /** Number of files with features extracted */
  extractedFiles: number;
  percentComplete: number;
  elapsedMs: number;
  currentFile?: string;
  featureHealthCheckedFiles: number;
  completeFeatureFiles: number;
  completeFeaturePercent: number | null;
  /**
   * Memory and engine counters sampled live.
   *
   * A full corpus pass has died with "Out of memory" during WASM instantiation at three
   * different points, and everything known about it came from a post-mortem crash report
   * -- one number, no history, no way to distinguish a leak from a spike. Reported on
   * every progress tick so exhaustion is visible while it develops.
   */
  resources?: ClassifyResourceProgress;
  /**
   * Live result of the feature-integrity assertion, e.g. "integrity=ok(12000)". Surfaced
   * on every tick so a systematically wrong corpus is visible in the first minute rather
   * than discovered by auditing feature distributions afterwards.
   */
  integrity?: string;
}

export interface ClassifyResourceProgress {
  rssBytes: number;
  heapUsedBytes: number;
  externalBytes: number;
  arrayBuffersBytes: number;
  rssGrowthBytes: number;
  rssGrowthBytesPerThousandSongs: number | null;
  /** Render-pool totals. Absent before any render worker has completed a job. */
  renderWorkers?: number;
  renderEnginesCreated?: number;
  renderEnginesLive?: number;
  /** Summed across render-worker isolates. Where WASM linear memory shows up. */
  renderWorkerExternalBytes?: number;
  renderWorkerArrayBuffersBytes?: number;
  warnings: string[];
}

export type AutoTagProgressCallback = (progress: AutoTagProgress) => void;

export interface GenerateAutoTagsOptions {
  extractMetadata?: ExtractMetadata;
  featureExtractor?: FeatureExtractor;
  predictRatings?: PredictRatings;
  onProgress?: AutoTagProgressCallback;
  threads?: number;
  onThreadUpdate?: (update: ThreadActivityUpdate) => void;
  render?: RenderWav;
  /** Only classify SIDs under this relative path prefix (POSIX or platform separators).
   * Example: "C64Music/DEMOS" */
  sidPathPrefix?: string;
  /** Only process the first N songs (after filtering). */
  limit?: number;
  /** Skip songs that are already classified (based on auto-tags.json, not WAV files).
   * This option is ignored if forceRebuild is true. */
  skipAlreadyClassified?: boolean;
  /** Delete WAV files after classification to conserve storage. */
  deleteWavAfterClassification?: boolean;
  /**
   * Override path for the detailed per-song lifecycle JSONL log.
   * Defaults to `logs/classification-detailed.jsonl` under process.cwd().
   * Pass a temp-dir path in tests to avoid writing to the project root.
   */
  lifecycleLogPath?: string;
  /**
   * Path to an existing features JSONL file to resume Phase 2 from.
   * When set, Phase 1 (WAV rendering and feature extraction) is skipped entirely
   * and ratings are computed directly from the provided file.
   */
  resumeFromFeaturesFile?: string;
}

export interface GenerateAutoTagsMetrics extends PerformanceMetrics {
  totalFiles: number;
  autoTaggedCount: number;
  manualOnlyCount: number;
  mixedCount: number;
  predictionsGenerated: number;
  /** Number of songs skipped because they were already classified */
  skippedAlreadyClassified: number;
  renderedFallbackCount: number;
  metadataOnlyCount: number;
  failedCount: number;
  retriedCount: number;
  degradedCount: number;
  peakRssMb: number;
}

export interface GenerateAutoTagsResult {
  autoTagged: string[];
  manualEntries: string[];
  mixedEntries: string[];
  metadataFiles: string[];
  tagFiles: string[];
  /** Path to JSONL file with classification records (written incrementally) */
  jsonlFile: string;
  /** Number of records written to JSONL file */
  jsonlRecordCount: number;
  /** Path to structured per-song lifecycle telemetry */
  telemetryFile: string;
  /** Path to structured classification failures */
  failureFile: string;
  metrics: GenerateAutoTagsMetrics;
}

interface AutoTagJob {
  sidFile: string;
  relativePath: string;
  posixRelative: string;
  songIndex: number;
  songCount: number;
  metadata: SidMetadata;
  manualRecord: ManualTagRecord | null;
  wavPath: string;
  targetDurationMs?: number;
  queueIndex: number;
}

function formatFeatureHealthIssueLog(params: {
  sidFile: string;
  songIndex?: number;
  songCount: number;
  renderEngine: RenderEngine;
  featureMode: ClassificationFeatureMode;
  report: ReturnType<typeof inspectFeatureVectorHealth>;
}): string {
  const songSuffix = params.songCount > 1 && typeof params.songIndex === "number"
    ? ` song=${params.songIndex}/${params.songCount}`
    : "";
  const metadata = [
    `renderEngine=${params.renderEngine}`,
    `featureMode=${params.featureMode}`,
    `featureVariant=${params.report.featureVariant ?? "unknown"}`,
    `sidFeatureVariant=${params.report.sidFeatureVariant ?? "unknown"}`,
    `featureSetVersion=${params.report.featureSetVersion ?? "unknown"}`,
  ].join(" ");

  return [
    "[feature-health-issue]",
    `path=${params.sidFile}${songSuffix}`,
    metadata,
    `vector=${JSON.stringify(params.report.vector)}`,
    `unhealthy=[${params.report.unhealthyElements.join(", ")}]`,
  ].join(" ");
}

export async function generateAutoTags(
  plan: ClassificationPlan,
  options: GenerateAutoTagsOptions = {}
): Promise<GenerateAutoTagsResult> {
  const startTime = Date.now();
  const classificationRuntimeModes = resolveClassificationRuntimeModes(plan.config);
  const classificationRenderEngine = classificationRuntimeModes[0]?.renderEngine ?? resolveClassificationPreferredEngine(plan.config, { warnOnDegraded: true });
  let renderedFallbackCount = 0;
  let metadataOnlyCount = 0;
  let failedCount = 0;
  let retriedCount = 0;
  let degradedCount = 0;
  let featureHealthCheckedFiles = 0;
  let completeFeatureFiles = 0;
  let peakRssMb = getProcessRssMb();
  
  // If force rebuild is requested, we typically clean the whole audio cache to
  // guarantee fresh renders. However, when running a filtered classification
  // (sidPathPrefix/limit), a full cache purge is surprising and very expensive.
  // The per-file force-rebuild logic already re-renders selected WAVs.
  if (plan.forceRebuild && !options.sidPathPrefix) {
    classifyLogger.info("Force rebuild requested - cleaning audio cache...");
    const deletedCount = await cleanAudioCache(plan.audioCachePath);
    classifyLogger.info(`Deleted ${deletedCount} audio files from cache`);
  } else if (plan.forceRebuild && options.sidPathPrefix) {
    classifyLogger.info(
      `Force rebuild requested (sidPathPrefix=${options.sidPathPrefix}) - skipping full audio cache clean`
    );
  }
  
  let sidFiles = await collectSidFiles(plan.sidPath);
  if (options.sidPathPrefix) {
    const normalizedPrefix = toPosixRelative(options.sidPathPrefix).replace(/\/$/, "");
    sidFiles = sidFiles.filter((sidFile) => {
      const relative = toPosixRelative(resolveRelativeSidPath(plan.sidPath, sidFile));
      return relative === normalizedPrefix || relative.startsWith(`${normalizedPrefix}/`);
    });
  }

  // Ensure deterministic traversal regardless of filesystem ordering.
  sidFiles = [...sidFiles].sort((a, b) => {
    const ra = toPosixRelative(resolveRelativeSidPath(plan.sidPath, a));
    const rb = toPosixRelative(resolveRelativeSidPath(plan.sidPath, b));
    return ra.localeCompare(rb);
  });
  const extractMetadata = options.extractMetadata ?? defaultExtractMetadata;
  const wavFeatureExtractorBase = options.featureExtractor ?? defaultFeatureExtractor;
  const wavFeatureExtractor = withFeatureExtractionPool(plan, wavFeatureExtractorBase, options.threads);
  // When the WASM feature pool is active, SID-native extraction happens inside the
  // worker threads (reading the trace sidecar written by the WAV render workers).
  // In that case we use the pool result directly to avoid serialising the same
  // work on the main thread. Without the pool (threads=1 / no WASM) we fall back
  // to the hybrid extractor which runs SID-native on the main thread.
  const poolIsActive = !options.featureExtractor
    && classificationRenderEngine === "wasm"
    && resolveThreadCount(options.threads ?? plan.config.threads) > 1;
  const strictHybridFeatureExtractor = createStrictHybridFeatureExtractor(wavFeatureExtractor, defaultSidNativeFeatureExtractor);
  const extractFeaturesForMode = async (
    runtimeMode: ClassificationRuntimeMode,
    extractOptions: ExtractFeaturesOptions,
  ): Promise<FeatureVector> => {
    const extractor = options.featureExtractor
      ? wavFeatureExtractor
      : poolIsActive
        ? wavFeatureExtractor
        : runtimeMode.featureMode === "hybrid"
          ? strictHybridFeatureExtractor
          : wavFeatureExtractor;
    const features = await extractor(extractOptions);
    return applyRuntimeModeToFeatures(features, runtimeMode);
  };
  const predictRatingsOverride = options.predictRatings;
  const onProgress = options.onProgress;
  const onThreadUpdate = options.onThreadUpdate;
  const render = options.render ?? defaultRenderWav;
  const skipAlreadyClassified = options.skipAlreadyClassified ?? false;
  const deleteWavAfterClassification = options.deleteWavAfterClassification ?? false;

  const autoTagged: string[] = [];
  const manualEntries: string[] = [];
  const mixedEntries: string[] = [];
  const metadataFiles: string[] = [];
  const tagFiles: string[] = [];
  const renderedWavFiles: string[] = []; // Track WAV files for potential cleanup
  let predictionsGenerated = 0;
  let skippedAlreadyClassifiedCount = 0;
  let renderedFilesCount = 0; // Files that required WAV rendering
  let cachedFilesCount = 0; // Files that used cached WAV files
  let extractedFilesCount = 0; // Files with features extracted

  const grouped = new Map<string, Map<string, AutoTagEntry>>();
  const songlengthPromises = new Map<string, Promise<number[] | undefined>>();

  const integrityTally = createFeatureIntegrityTally();

  const buildFeatureHealthProgress = () => ({
    featureHealthCheckedFiles,
    completeFeatureFiles,
    completeFeaturePercent:
      featureHealthCheckedFiles > 0 ? (completeFeatureFiles / featureHealthCheckedFiles) * 100 : null,
  });

  /**
   * Sampled on every progress tick. The render-pool half matters most: engines are
   * created and disposed PER JOB inside worker threads, so the main process cannot
   * observe the allocation that actually fails.
   */
  const buildResourceProgress = (
    songsSoFar: number,
  ): { resources: ClassifyResourceProgress; integrity: string } => {
    const snapshot = snapshotResourceMetrics(songsSoFar);
    const pool = rendererPool?.resourceSummary();
    const warnings = resourceWarnings(snapshot);
    if (pool && pool.enginesLive > pool.workers + 2) {
      warnings.push(
        `${pool.enginesLive} render engines live across ${pool.workers} workers;`
        + " one per busy worker is expected, so engines are outliving their jobs",
      );
    }
    return {
      integrity: formatFeatureIntegrity(integrityTally),
      resources: {
        rssBytes: snapshot.rssBytes,
        heapUsedBytes: snapshot.heapUsedBytes,
        externalBytes: snapshot.externalBytes,
        arrayBuffersBytes: snapshot.arrayBuffersBytes,
        rssGrowthBytes: snapshot.rssGrowthBytes,
        // Withheld below 500 songs: one-off startup allocation dominates and extrapolating
        // it produced figures like "23,533Mi per 1000 songs" from a 40-song run.
        rssGrowthBytesPerThousandSongs:
          snapshot.songsProcessed >= 500 ? snapshot.rssGrowthBytesPerThousandSongs : null,
        ...(pool
          ? {
            renderWorkers: pool.workers,
            renderEnginesCreated: pool.enginesCreated,
            renderEnginesLive: pool.enginesLive,
            renderWorkerExternalBytes: pool.totalWorkerExternalBytes,
            renderWorkerArrayBuffersBytes: pool.totalWorkerArrayBuffersBytes,
          }
          : {}),
        warnings,
      },
    };
  };
  
  // Set up JSONL file for incremental writes during classification
  const classifiedPath = plan.config.classifiedPath ?? path.join(plan.tagsPath, "classified");
  await ensureDir(classifiedPath);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").split("Z")[0];
  const jsonlFile = path.join(classifiedPath, `classification_${timestamp}.jsonl`);
  const telemetryFile = path.join(classifiedPath, `classification_${timestamp}.events.jsonl`);
  const failureFile = path.join(classifiedPath, `classification_${timestamp}.failures.jsonl`);
  let jsonlRecordCount = 0;

  // Intermediate file: extracted features + metadata in deterministic order.
  // This enables dataset-normalized deterministic ratings without holding the full dataset in memory.
  // If resumeFromFeaturesFile is provided, use that file directly (Phase 1 will be skipped).
  const featuresJsonlFile = options.resumeFromFeaturesFile
    ? path.resolve(options.resumeFromFeaturesFile)
    : path.join(classifiedPath, `features_${timestamp}.jsonl`);
  if (!options.resumeFromFeaturesFile) {
    await rm(featuresJsonlFile, { force: true });
  }
  await rm(jsonlFile, { force: true });
  await rm(telemetryFile, { force: true });
  await rm(failureFile, { force: true });
  const telemetry = new ClassificationTelemetryLogger(telemetryFile);
  const runContext = resolveClassificationRunContext();
  const songStartTimestamps = new Map<number, number>();

  // Detailed per-song lifecycle log (spec-format JSONL, one event per stage start/end).
  // Defaults to logs/classification-detailed.jsonl under process.cwd(); tests can redirect via lifecycleLogPath.
  const lifecycleLogPath = options.lifecycleLogPath
    ?? path.resolve(process.cwd(), "logs", "classification-detailed.jsonl");
  await ensureDir(path.dirname(lifecycleLogPath));
  
  // Cache for auto-tags.json files to avoid repeated reads for songs in the same directory
  const autoTagsCache = new Map<string, Record<string, unknown> | null>();

  /**
   * Songs already extracted by a previous, unfinished run of this corpus.
   *
   * See resume-index.ts for why the auto-tags cannot answer this and the features JSONL
   * has to. Empty unless a resume was requested.
   */
  let alreadyExtractedKeys = new Set<string>();
  const loadPreviouslyExtracted = async (): Promise<void> => {
    alreadyExtractedKeys = await indexExtractedSongs(
      plan.config.classifiedPath ?? path.join(plan.tagsPath, "classified"),
    );
    if (alreadyExtractedKeys.size > 0) {
      classifyLogger.info(
        `Resume: ${alreadyExtractedKeys.size} songs already extracted in a previous run of this corpus`,
      );
    }
  };

  const checkAlreadyClassified = async (
    sidFile: string,
    songIndex?: number
  ): Promise<boolean> => {
    const relativePath = resolveRelativeSidPath(plan.sidPath, sidFile);
    const autoTagsFile = resolveAutoTagFilePath(
      plan.tagsPath,
      relativePath,
      plan.classificationDepth
    );
    
    // Check cache first
    let tags = autoTagsCache.get(autoTagsFile);
    if (tags === undefined) {
      // Not in cache, load and cache it
      if (await pathExists(autoTagsFile)) {
        try {
          const content = await readFile(autoTagsFile, "utf8");
          tags = JSON.parse(content) as Record<string, unknown>;
        } catch (error) {
          classifyLogger.warn(`Error reading auto-tags for ${relativePath}: ${(error as Error).message}`);
          tags = null;
        }
      } else {
        tags = null;
      }
      autoTagsCache.set(autoTagsFile, tags);
    }
    
    if (tags) {
      const baseKey = toPosixRelative(resolveAutoTagKey(relativePath, plan.classificationDepth));
      const key = songIndex !== undefined ? `${baseKey}:${songIndex}` : baseKey;

      if (key in tags) {
        const entry = tags[key] as Record<string, unknown>;
        if (entry && (typeof entry.e === "number" || typeof entry.m === "number" || typeof entry.c === "number")) {
          return true;
        }
      }
    }

    // Falls through to the features JSONL, which is the only record a crashed run
    // leaves behind. Without this a resume re-renders everything it had already done.
    return alreadyExtractedKeys.has(resumeKeyFor(toPosixRelative(relativePath), songIndex));
  };

  const getSongDurations = (sidFile: string): Promise<number[] | undefined> => {
    const existing = songlengthPromises.get(sidFile);
    if (existing) {
      return existing;
    }
    const pending = lookupSongDurationsMs(sidFile, plan.sidPath).catch((error) => {
      classifyLogger.warn(
        `Failed to resolve song length for ${path.relative(plan.sidPath, sidFile)}: ${(error as Error).message}`
      );
      return undefined;
    });
    songlengthPromises.set(sidFile, pending);
    return pending;
  };

  const buildSongTelemetryRecord = (
    event: string,
    song: { posixRelative: string; songCount: number; queueIndex: number; songIndex?: number },
    details: Record<string, JsonValue> = {}
  ): Record<string, JsonValue> => {
    const record: Record<string, JsonValue> = {
      event,
      timestamp: new Date().toISOString(),
      sidPath: song.posixRelative,
      songCount: song.songCount,
      queueIndex: song.queueIndex,
      ...details,
    };
    if (song.songCount > 1 && typeof song.songIndex === "number") {
      record.songIndex = song.songIndex;
    }
    return record;
  };

  // Collect SID metadata and count total songs using shared utility
  const { sidMetadataCache, totalSongs } = await collectSidMetadataAndSongCount(sidFiles);
  const configuredLimit = options.limit;
  const totalFiles = typeof configuredLimit === "number"
    ? Math.min(totalSongs, Math.max(0, Math.floor(configuredLimit)))
    : totalSongs;
  const baseConcurrency = resolveThreadCount(options.threads ?? plan.config.threads);
  // Keep the outer pipeline depth aligned with the worker pools. Full-corpus
  // reruns hold onto rendered audio, feature buffers, and worker state long
  // enough that oversubscribing the outer queue materially increases peak
  // memory without improving end-to-end throughput.
  const taggingConcurrency = baseConcurrency;
  telemetry.emit({
    event: "run_start",
    timestamp: new Date().toISOString(),
    telemetryVersion: 1,
    command: runContext.command,
    cwd: runContext.cwd,
    mode: runContext.mode ?? "unknown",
    fullRerun: runContext.fullRerun ?? plan.forceRebuild,
    sidPath: plan.sidPath,
    classifiedPath,
    classificationJsonlFile: jsonlFile,
    failureFile,
    featuresJsonlFile,
    telemetryFile,
    totalFiles,
    threads: taggingConcurrency,
  });

  // Initialise the detailed lifecycle logger now that we know totalFiles.
  const lifecycle = new SongLifecycleLogger(lifecycleLogPath, totalFiles);
  lifecycle.emitRunStart(runContext);
  beginResourceTracking();

  if (skipAlreadyClassified && !plan.forceRebuild) {
    await loadPreviouslyExtracted();
  }

  const jobs: AutoTagJob[] = [];
  let metadataProcessed = 0;

  const maxRenderMs = getMaxClassificationRenderMs(plan.config);

  let songsQueued = 0;

  for (const sidFile of sidFiles) {
    const relativePath = resolveRelativeSidPath(plan.sidPath, sidFile);
    const posixRelative = toPosixRelative(relativePath);

    const metadata = await extractMetadata({
      sidFile,
      relativePath: posixRelative
    });

    const fullMetadata = sidMetadataCache.get(sidFile);
    const metadataPath = await writeMetadataRecord(plan, sidFile, metadata, fullMetadata);
    metadataFiles.push(metadataPath);

    const songCount = fullMetadata?.songs ?? 1;
    const manualRecord = await loadManualTagRecord(plan.sidPath, plan.tagsPath, sidFile);
    const durations = await getSongDurations(sidFile);

    for (let songIndex = 1; songIndex <= songCount; songIndex++) {
      if (typeof configuredLimit === "number" && songsQueued >= configuredLimit) {
        break;
      }
      if (onProgress && metadataProcessed % AUTOTAG_PROGRESS_INTERVAL === 0) {
        onProgress({
          phase: "metadata",
          totalFiles,
          processedFiles: metadataProcessed,
          renderedFiles: renderedFilesCount,
          cachedFiles: cachedFilesCount,
          extractedFiles: extractedFilesCount,
          percentComplete: totalFiles === 0 ? 100 : (metadataProcessed / totalFiles) * 100,
          elapsedMs: Date.now() - startTime,
          currentFile: `${path.basename(sidFile)} [${songIndex}/${songCount}]`,
          ...buildFeatureHealthProgress(),
        });
      }
      metadataProcessed += 1;

      // Skip songs that are already classified if requested (using cached check)
      if (skipAlreadyClassified && !plan.forceRebuild) {
        const alreadyClassified = await checkAlreadyClassified(
          sidFile,
          songCount > 1 ? songIndex : undefined
        );
        if (alreadyClassified) {
          skippedAlreadyClassifiedCount += 1;
          telemetry.emit(
            buildSongTelemetryRecord(
              "song_skipped",
              {
                posixRelative,
                songCount,
                songIndex: songCount > 1 ? songIndex : undefined,
                queueIndex: jobs.length,
              },
              {
                reason: "already_classified",
              }
            )
          );
          classifyLogger.debug(`Skipping already classified: ${path.basename(sidFile)} [${songIndex}/${songCount}]`);
          continue;
        }
      }

      const wavPath = resolveWavPath(plan, sidFile, songCount > 1 ? songIndex : undefined);
      const index = Math.min(Math.max(songIndex - 1, 0), (durations?.length ?? 1) - 1);
      const hvscDuration = durations?.[index];

      const cappedDuration =
        typeof hvscDuration === "number" && Number.isFinite(hvscDuration) && hvscDuration > 0
          ? Math.min(hvscDuration, maxRenderMs)
          : maxRenderMs;
      const queueIndex = jobs.length;
      const queuedJob: AutoTagJob = {
        sidFile,
        relativePath,
        posixRelative,
        songIndex,
        songCount,
        metadata,
        manualRecord,
        wavPath,
        targetDurationMs: cappedDuration,
        queueIndex,
      };
      jobs.push(queuedJob);
      telemetry.emit(
        buildSongTelemetryRecord("song_queued", queuedJob, {
          targetDurationMs: cappedDuration,
        })
      );
      // Lifecycle: QUEUED stage (instantaneous — marks entry into the work queue)
      const songIdForQueue = songCount > 1 ? `${posixRelative}:${songIndex}` : posixRelative;
      const queuedKey = lifecycle.stageStart({
        songIndex: queueIndex,
        songPath: posixRelative,
        songId: songIdForQueue,
        stage: "QUEUED",
      });
      lifecycle.stageEnd(queuedKey, {
        songIndex: queueIndex,
        songPath: posixRelative,
        songId: songIdForQueue,
        stage: "QUEUED",
      });
      songsQueued += 1;
    }

    if (typeof configuredLimit === "number" && songsQueued >= configuredLimit) {
      break;
    }
  }
  
  if (skipAlreadyClassified && skippedAlreadyClassifiedCount > 0) {
    classifyLogger.info(`Skipped ${skippedAlreadyClassifiedCount} already classified songs`);
  }


  let processedSongs = 0;

  // Renderer pool for inline WAV rendering during tagging phase.
  // Lazily instantiated only if a missing WAV forces rendering.
  const shouldUsePool = render === defaultRenderWav && classificationRenderEngine === 'wasm';
  let rendererPool: WasmRendererPool | null = null;
  const emitTaggingProgress = (currentFile?: string): void => {
    if (!onProgress) {
      return;
    }
    onProgress({
      phase: "tagging",
      totalFiles,
      processedFiles: processedSongs,
      renderedFiles: renderedFilesCount,
      cachedFiles: cachedFilesCount,
      extractedFiles: extractedFilesCount,
      percentComplete: totalFiles === 0 ? 100 : (processedSongs / totalFiles) * 100,
      elapsedMs: Date.now() - startTime,
      currentFile,
      ...buildFeatureHealthProgress(),
      ...buildResourceProgress(processedSongs),
    });
  };

  try {
    type IntermediateRecord = {
      sid_path: string;
      song_index?: number;
      song_count: number;
      queue_index: number;
      metadata: SidMetadata;
      manual_ratings: PartialTagRatings | null;
      features: FeatureVector;
      render_engine: string;
      /**
       * Which SID emulation produced the audio, when the renderer was the WASM one.
       *
       * `render_engine` cannot carry this: it holds "wasm" and three separate call
       * sites branch on that exact value to decide whether a register trace is
       * available, and 34 of the 58 similarity dimensions are derived from that
       * trace. Making it more specific would silently switch them off.
       *
       * Recorded because mixing emulations within a corpus produces features that
       * are not comparable, and until now nothing downstream could tell which
       * emulation a track came from -- so a corpus half-rendered by each was
       * indistinguishable from a clean one.
       */
      sid_engine: string | null;
      degraded: boolean;
      classification_depth: number;
      auto_file_path: string;
      auto_key: string;
    };

    type ClassificationFailureRecord = {
      sid_path: string;
      song_index?: number;
      song_count: number;
      queue_index: number;
      render_engine: string;
      feature_mode: ClassificationFeatureMode;
      retry_count: number;
      degraded: boolean;
      error: string;
      stack?: string;
      failed_at: string;
      degraded_reason?: string;
    };

    const renderEngineForRecords = classificationRenderEngine;
    let warnedAboutTruncatedFeatureFile = false;

    const parseCompleteFeatureRecord = (line: string, lineNumber: number): IntermediateRecord => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        throw new Error(
          "Invalid complete features JSONL record in " + featuresJsonlFile + " at line " + lineNumber
          + ": " + (error instanceof Error ? error.message : String(error)),
          { cause: error },
        );
      }
      if (!parsed || typeof parsed !== "object" || !("features" in parsed)
        || !(parsed as { features?: unknown }).features || typeof (parsed as { features?: unknown }).features !== "object") {
        throw new Error(
          "Invalid complete features JSONL record in " + featuresJsonlFile + " at line " + lineNumber
          + ": expected an object with features",
        );
      }
      return parsed as IntermediateRecord;
    };

    /**
     * Visit every complete record in the features file, tolerating a truncated tail.
     *
     * A run that is killed part-way through an append leaves an unterminated final line.
     * That record is incomplete, so it is dropped and its song reclassified; any earlier
     * line that will not parse is a different problem and is reported rather than
     * skipped, because silently dropping it would quietly shrink the corpus.
     *
     * Records are handed to the caller one at a time rather than returned as an array.
     * The full corpus is 87,868 records of roughly a hundred features each, and holding
     * every parsed record at once costs several times what the file itself does.
     */
    const forEachFeatureRecord = async (
      onRecord: (record: IntermediateRecord) => void | Promise<void>,
      options: { allowMissing?: boolean } = {},
    ): Promise<number> => {
      let content: string;
      try {
        content = await readFile(featuresJsonlFile, "utf8");
      } catch (error) {
        if (options.allowMissing === true && (error as NodeJS.ErrnoException).code === "ENOENT") {
          return 0;
        }
        throw error;
      }

      const endsWithNewline = content.length === 0 || content.endsWith("\n");
      let visited = 0;
      let lineStart = 0;
      let lineNumber = 0;
      while (lineStart <= content.length) {
        const newlineAt = content.indexOf("\n", lineStart);
        const isFinalLine = newlineAt === -1;
        if (isFinalLine && lineStart === content.length) {
          break;
        }
        const line = content.slice(lineStart, isFinalLine ? content.length : newlineAt);
        lineStart = isFinalLine ? content.length + 1 : newlineAt + 1;
        lineNumber += 1;
        if (line.trim().length === 0) {
          continue;
        }

        let record: IntermediateRecord;
        try {
          record = parseCompleteFeatureRecord(line, lineNumber);
        } catch (error) {
          const isTruncatedTail = isFinalLine && !endsWithNewline
            && error instanceof Error && error.cause instanceof SyntaxError;
          if (!isTruncatedTail) {
            throw error;
          }
          if (!warnedAboutTruncatedFeatureFile) {
            classifyLogger.warn(
              "[classify-resume] discarding truncated final JSONL record from " + featuresJsonlFile,
            );
            warnedAboutTruncatedFeatureFile = true;
          }
          continue;
        }
        visited += 1;
        await onRecord(record);
      }

      return visited;
    };

    const builder = new DeterministicRatingModelBuilder();
    const intermediateBuffer = new Map<number, IntermediateRecord>();
    // Indices of jobs that were intentionally skipped (e.g. WASM-unrenderable SIDs).
    // A skip at index N must not orphan all features at indices N+1, N+2, … in the
    // intermediateBuffer — flushIntermediate advances past skipped slots.
    const skippedIntermediateIndices = new Set<number>();
    // The feature mode each buffered record was produced under. The failure record the
    // flush writes for a rejected song needs it, and the intermediate record does not
    // carry it — adding a field there would change the shape of the features file.
    const featureModeByIntermediateIndex = new Map<number, ClassificationFeatureMode>();
    let nextIntermediateIndex = 0;
    let intermediateFlushChain: Promise<void> = Promise.resolve();

    const flushIntermediate = async (): Promise<void> => {
      while (true) {
        // Advance past intentionally-skipped slots so a WASM render failure at
        // index N does not permanently block features for indices N+1, N+2, …
        while (skippedIntermediateIndices.has(nextIntermediateIndex)) {
          skippedIntermediateIndices.delete(nextIntermediateIndex);
          nextIntermediateIndex += 1;
        }
        const rec = intermediateBuffer.get(nextIntermediateIndex);
        if (!rec) return;
        intermediateBuffer.delete(nextIntermediateIndex);
        const recFeatureMode = featureModeByIntermediateIndex.get(nextIntermediateIndex)
          ?? classificationRuntimeModes[0]?.featureMode
          ?? "wav-only";
        featureModeByIntermediateIndex.delete(nextIntermediateIndex);

        // Asserted as records are produced, not after the run. A systematically wrong
        // corpus is caught in the first minute instead of after hours of rendering, and
        // the wrong data never reaches an export.
        const integrityViolations = recordFeatureIntegrity(
          integrityTally,
          `${rec.sid_path}#${rec.song_index ?? 1}`,
          rec.features,
        );
        if (integrityViolations.length > 0) {
          classifyLogger.warn(
            `[feature-integrity] ${rec.sid_path}#${rec.song_index ?? 1}: `
            + integrityViolations.map((violation) => violation.detail).join("; "),
          );
        }
        // NaN and Infinity serialise to JSON null, which every downstream reader takes
        // for a MISSING feature rather than a broken one, so the record must not be
        // written. This is a per-song failure, not a run failure: one pathological tune
        // in 87,868 is not a reason to discard hours of rendering, and the corpus-wide
        // integrity threshold below is what catches a defect producing them in bulk.
        const nonFiniteViolation = integrityViolations.find((violation) => violation.kind === "non_finite_value");
        if (nonFiniteViolation) {
          const songLabel = rec.sid_path + "#" + (rec.song_index ?? 1);
          const message = "Classification rejected non-finite feature for " + songLabel
            + ": " + nonFiniteViolation.detail;
          classifyLogger.warn(message);
          failedCount += 1;
          const rejection: ClassificationFailureRecord = {
            sid_path: rec.sid_path,
            song_count: rec.song_count,
            queue_index: rec.queue_index,
            render_engine: rec.render_engine,
            feature_mode: recFeatureMode,
            retry_count: 0,
            degraded: rec.degraded,
            error: message,
            failed_at: new Date().toISOString(),
          };
          if (rec.song_index !== undefined) {
            rejection.song_index = rec.song_index;
          }
          await queueJsonlWrite(failureFile, [rejection as unknown as JsonValue], {
            phase: "classification-failure",
            itemIndex: nextIntermediateIndex,
          });
          nextIntermediateIndex += 1;
          continue;
        }
        const integrityBreach = featureIntegrityBreach(integrityTally);
        if (integrityBreach) {
          throw new Error(
            `Classification aborted by the feature-integrity check: ${integrityBreach}. `
            + "This indicates a defect producing internally inconsistent records rather than "
            + "difficult individual tunes; continuing would spend hours producing a corpus "
            + "that has to be discarded.",
          );
        }

        builder.add(rec.features);
        await appendCanonicalJsonLines(featuresJsonlFile, [rec as unknown as JsonValue], {
          details: { phase: "features", itemIndex: nextIntermediateIndex },
        });
        telemetry.emit(
          buildSongTelemetryRecord(
            "features_persisted",
            {
              posixRelative: rec.sid_path,
              songCount: rec.song_count,
              songIndex: rec.song_index,
              queueIndex: rec.queue_index,
            },
            {
              itemIndex: nextIntermediateIndex,
            }
          )
        );
        nextIntermediateIndex += 1;
      }
    };

    // Fast-path: empty dataset. Keep metrics/timing consistent and avoid reading
    // intermediate files that were never created.
    // In resume mode, skip this fast-path: Phase 2 must run to process the features file.
    if (jobs.length === 0 && !options.resumeFromFeaturesFile) {
      await ensureDir(path.dirname(jsonlFile));
      await writeFile(jsonlFile, "", "utf8");
      const endTime = Date.now();
      const metrics: GenerateAutoTagsMetrics = {
        startTime,
        endTime,
        durationMs: endTime - startTime,
        totalFiles: 0,
        autoTaggedCount: 0,
        manualOnlyCount: 0,
        mixedCount: 0,
        predictionsGenerated: 0,
        skippedAlreadyClassified: skippedAlreadyClassifiedCount,
        renderedFallbackCount: 0,
        metadataOnlyCount: 0,
        failedCount: 0,
        retriedCount: 0,
        degradedCount: 0,
        peakRssMb,
      };
      return {
        autoTagged,
        manualEntries,
        mixedEntries,
        metadataFiles,
        tagFiles,
        jsonlFile,
        jsonlRecordCount,
        telemetryFile,
        failureFile,
        metrics,
      };
    }

    if (!options.resumeFromFeaturesFile) {
    await runConcurrent(jobs, taggingConcurrency, async (job, context) => {
      const songLabel = formatSongLabel(plan, job.sidFile, job.songCount, job.songIndex);
      const emitSongEvent = (event: string, details: Record<string, JsonValue> = {}): void => {
        telemetry.emit(
          buildSongTelemetryRecord(event, job, {
            threadId: context.threadId,
            ...details,
          })
        );
      };
      const emitSongOutcome = (
        event: "song_complete" | "song_failed" | "song_skipped",
        details: Record<string, JsonValue> = {}
      ): void => {
        const startedAt = songStartTimestamps.get(job.queueIndex);
        const { totalDurationMs, ...remainingDetails } = details;
        void totalDurationMs;
        const payload: Record<string, JsonValue> = { ...remainingDetails };
        if (typeof startedAt === "number") {
          payload.totalDurationMs = Date.now() - startedAt;
        }
        emitSongEvent(event, payload);
      };

      const wavDir = path.dirname(job.wavPath);
      const taggingStartedAt = Date.now();
      songStartTimestamps.set(job.queueIndex, taggingStartedAt);
      emitSongEvent("song_start");

      // Lifecycle: STARTED stage — covers the full concurrent processing for this song.
      const songId = job.songCount > 1 ? `${job.posixRelative}:${job.songIndex}` : job.posixRelative;
      const lifecycleBase = { songIndex: job.queueIndex, songPath: job.posixRelative, songId, workerId: context.threadId, threadId: String(context.threadId) };
      const startedKey = lifecycle.stageStart({ ...lifecycleBase, stage: "STARTED" });
      onThreadUpdate?.({
        threadId: context.threadId,
        phase: "tagging",
        status: "working",
        file: songLabel,
        timestamp: taggingStartedAt,
        songIndex: job.songCount > 1 ? job.songIndex : undefined,
      });
      const manualRatings: PartialTagRatings | null = job.manualRecord?.ratings ?? null;
      let extractedFeatures: FeatureVector | null = null;
      let finalRenderResult: ClassificationRenderResult | null = null;
      let finalRuntimeMode: ClassificationRuntimeMode | null = null;

      for (const [attemptIndex, runtimeMode] of classificationRuntimeModes.entries()) {
        finalRuntimeMode = runtimeMode;
        try {
          // Always ensure we have a WAV and extract features for every song.
          // Stations depend on objective features, not just ratings.
          const wavNeedsRefresh = await needsWavRefresh(job.sidFile, job.wavPath, attemptIndex > 0, plan.config);
          if (wavNeedsRefresh) {
            emitSongEvent("render_start", {
              attempt: attemptIndex + 1,
              renderEngine: runtimeMode.renderEngine,
              featureMode: runtimeMode.featureMode,
              targetDurationMs: job.targetDurationMs ?? 0,
              wavPath: job.wavPath,
            });
            const renderingKey = lifecycle.stageStart({
              ...lifecycleBase,
              stage: "RENDERING",
              extra: {
                wavPath: job.wavPath,
                targetDurationMs: job.targetDurationMs ?? 0,
                attempt: attemptIndex + 1,
                renderEngine: runtimeMode.renderEngine,
                featureMode: runtimeMode.featureMode,
              },
            });
            const buildStartedAt = Date.now();
            onThreadUpdate?.({
              threadId: context.threadId,
              phase: "building",
              status: "working",
              file: songLabel,
              timestamp: buildStartedAt,
              songIndex: job.songCount > 1 ? job.songIndex : undefined,
            });

            const heartbeatInterval = setInterval(() => {
              const now = Date.now();
              onThreadUpdate?.({
                threadId: context.threadId,
                phase: "building",
                status: "working",
                file: songLabel,
                timestamp: now,
                isHeartbeat: true,
                phaseDurationMs: now - buildStartedAt,
              });
            }, HEARTBEAT_INTERVAL_MS);

            const renderOptions = {
              sidFile: job.sidFile,
              wavFile: job.wavPath,
              renderEngine: runtimeMode.renderEngine,
              songIndex: job.songCount > 1 ? job.songIndex : undefined,
              targetDurationMs: job.targetDurationMs,
              captureTrace: runtimeMode.captureTrace,
              traceClock: sidMetadataCache.get(job.sidFile)?.clock,
              // See the note at the other render site: the window is scaled to the tune.
              ...(() => {
                const window = resolveAnalysisWindow(
                  typeof job.targetDurationMs === "number" && job.targetDurationMs > 0
                    ? job.targetDurationMs / 1000
                    : undefined,
                  resolveIntroSkipSec(plan.config),
                  resolveMaxClassifySec(plan.config),
                );
                return { traceIntroSkipSec: window.skipSeconds, traceAnalysisSec: window.analysisSeconds };
              })(),
            } satisfies Omit<RenderWavOptions, "maxRenderSeconds" | "renderSampleRate" | "maxRenderWallTimeMs" | "renderProfile">;

            try {
              if (shouldUsePool && rendererPool === null) {
                rendererPool = new WasmRendererPool(baseConcurrency);
              }

              finalRenderResult = await renderSongWithFallbacks(
                plan,
                renderOptions,
                async (attemptOptions) => {
                  if (rendererPool && attemptOptions.renderEngine === "wasm") {
                    return await rendererPool.render(attemptOptions);
                  }
                  return await render(attemptOptions);
                }
              );

              renderedWavFiles.push(job.wavPath);
              renderedFilesCount += 1;
              if (finalRenderResult.degraded) {
                renderedFallbackCount += 1;
              }
              peakRssMb = Math.max(peakRssMb, getProcessRssMb());
              emitSongEvent("render_complete", {
                attempt: attemptIndex + 1,
                durationMs: Date.now() - buildStartedAt,
                wavPath: job.wavPath,
                renderEngine: runtimeMode.renderEngine,
                featureMode: runtimeMode.featureMode,
                renderProfile: finalRenderResult.profile,
                degraded: runtimeMode.degraded || finalRenderResult.degraded,
                rssMb: getProcessRssMb(),
              });
              lifecycle.stageEnd(renderingKey, {
                ...lifecycleBase,
                stage: "RENDERING",
                extra: {
                  renderProfile: finalRenderResult.profile,
                  degraded: runtimeMode.degraded || finalRenderResult.degraded,
                },
              });
            } catch (renderError) {
              const msg = renderError instanceof Error ? renderError.message : String(renderError);
              classifyLogger.error(`[Thread ${context.threadId}] Render failed for ${songLabel}: ${msg}`);
              emitSongEvent("render_failed", {
                attempt: attemptIndex + 1,
                renderEngine: runtimeMode.renderEngine,
                featureMode: runtimeMode.featureMode,
                error: msg,
                rssMb: getProcessRssMb(),
              });
              lifecycle.stageError(renderingKey, { ...lifecycleBase, stage: "RENDERING", error: msg });
              throw renderError;
            } finally {
              clearInterval(heartbeatInterval);
            }

            const renderedKey = lifecycle.stageStart({
              ...lifecycleBase,
              stage: "RENDERED",
              extra: finalRenderResult
                ? {
                    renderProfile: finalRenderResult.profile,
                    degraded: runtimeMode.degraded || finalRenderResult.degraded,
                  }
                : undefined,
            });
            lifecycle.stageEnd(renderedKey, {
              ...lifecycleBase,
              stage: "RENDERED",
              extra: finalRenderResult
                ? {
                    renderProfile: finalRenderResult.profile,
                    degraded: runtimeMode.degraded || finalRenderResult.degraded,
                  }
                : undefined,
            });

            const resumeTaggingAt = Date.now();
            onThreadUpdate?.({
              threadId: context.threadId,
              phase: "tagging",
              status: "working",
              file: songLabel,
              timestamp: resumeTaggingAt,
            });
          } else {
            cachedFilesCount += 1;
            emitSongEvent("wav_cache_hit", {
              attempt: attemptIndex + 1,
              renderEngine: runtimeMode.renderEngine,
              featureMode: runtimeMode.featureMode,
              wavPath: job.wavPath,
            });
            const renderedKey = lifecycle.stageStart({ ...lifecycleBase, stage: "RENDERED", extra: { cacheHit: true } });
            lifecycle.stageEnd(renderedKey, { ...lifecycleBase, stage: "RENDERED", extra: { cacheHit: true } });
          }

          await updateDirectoryPlaylist(wavDir, { playlistName: "playlist.m3u8" });

          if (onProgress && processedSongs === 0) {
            emitTaggingProgress(songLabel);
          }

          const extractionStartedAt = Date.now();
          const extractionHeartbeatInterval = setInterval(() => {
            const now = Date.now();
            onThreadUpdate?.({
              threadId: context.threadId,
              phase: "tagging",
              status: "working",
              file: songLabel,
              timestamp: now,
              isHeartbeat: true,
              phaseDurationMs: now - extractionStartedAt,
            });
          }, HEARTBEAT_INTERVAL_MS);

          emitSongEvent("feature_extraction_start", {
            attempt: attemptIndex + 1,
            renderEngine: runtimeMode.renderEngine,
            featureMode: runtimeMode.featureMode,
            wavPath: job.wavPath,
          });
          const extractingKey = lifecycle.stageStart({ ...lifecycleBase, stage: "EXTRACTING" });
          try {
            extractedFeatures = await extractFeaturesForMode(runtimeMode, {
              wavFile: job.wavPath,
              sidFile: job.sidFile,
              songIndex: job.songCount > 1 ? job.songIndex : undefined,
              songCount: job.songCount,
            });
          } catch (featureError) {
            const message = featureError instanceof Error ? featureError.message : String(featureError);
            classifyLogger.error(
              `[Thread ${context.threadId}] Feature extraction failed for ${songLabel}: ${message}`
            );
            emitSongEvent("feature_extraction_failed", {
              attempt: attemptIndex + 1,
              renderEngine: runtimeMode.renderEngine,
              featureMode: runtimeMode.featureMode,
              error: message,
              wavPath: job.wavPath,
            });
            lifecycle.stageError(extractingKey, { ...lifecycleBase, stage: "EXTRACTING", error: message });
            throw featureError;
          } finally {
            clearInterval(extractionHeartbeatInterval);
          }
          extractedFilesCount += 1;
          peakRssMb = Math.max(peakRssMb, getProcessRssMb());
          const extractionDurationMs = Date.now() - extractionStartedAt;
          const featureCount = Object.keys(extractedFeatures).length;
          const usedEssentia = extractedFeatures.spectralCentroid !== undefined || extractedFeatures.rms !== undefined;
          emitSongEvent("feature_extraction_complete", {
            attempt: attemptIndex + 1,
            durationMs: extractionDurationMs,
            renderEngine: runtimeMode.renderEngine,
            featureMode: runtimeMode.featureMode,
            featureCount,
            featureVariant: extractedFeatures.featureVariant ?? (usedEssentia ? "essentia" : "unknown"),
            sidFeatureVariant: extractedFeatures.sidFeatureVariant ?? "unknown",
          });
          lifecycle.stageEnd(extractingKey, { ...lifecycleBase, stage: "EXTRACTING", extra: { featureCount } });
          const extractedKey = lifecycle.stageStart({ ...lifecycleBase, stage: "EXTRACTED", extra: { featureCount } });
          lifecycle.stageEnd(extractedKey, { ...lifecycleBase, stage: "EXTRACTED" });
          classifyLogger.debug(
            `[Thread ${context.threadId}] Extracted ${featureCount} features for ${songLabel} in ${extractionDurationMs}ms (Essentia: ${usedEssentia})`
          );
          featureHealthCheckedFiles += 1;
          const featureHealthReport = inspectFeatureVectorHealth(extractedFeatures);
          if (!featureHealthReport.healthy) {
            classifyLogger.info(
              formatFeatureHealthIssueLog({
                sidFile: job.sidFile,
                songIndex: job.songCount > 1 ? job.songIndex : undefined,
                songCount: job.songCount,
                renderEngine: runtimeMode.renderEngine,
                featureMode: runtimeMode.featureMode,
                report: featureHealthReport,
              })
            );
          }
          if (featureHealthReport.healthy) {
            completeFeatureFiles += 1;
          }
          break;
        } catch (attemptError) {
          const failure = attemptError instanceof Error ? attemptError : new Error(String(attemptError));
          const canRetry = attemptIndex + 1 < classificationRuntimeModes.length;
          peakRssMb = Math.max(peakRssMb, getProcessRssMb());

          if (canRetry) {
            retriedCount += 1;
            emitSongEvent("song_retry", {
              attempt: attemptIndex + 1,
              error: failure.message,
              nextRenderEngine: classificationRuntimeModes[attemptIndex + 1]?.renderEngine ?? null,
              nextFeatureMode: classificationRuntimeModes[attemptIndex + 1]?.featureMode ?? null,
            });
            continue;
          }

          failedCount += 1;
          skippedIntermediateIndices.add(context.itemIndex);
          intermediateFlushChain = intermediateFlushChain.then(flushIntermediate);
          lifecycle.stageError(startedKey, { ...lifecycleBase, stage: "STARTED", error: failure.message });

          const failureRecord: ClassificationFailureRecord = {
            sid_path: job.posixRelative,
            song_count: job.songCount,
            queue_index: job.queueIndex,
            render_engine: runtimeMode.renderEngine,
            feature_mode: runtimeMode.featureMode,
            retry_count: attemptIndex,
            degraded: runtimeMode.degraded,
            error: failure.message,
            failed_at: new Date().toISOString(),
          };
          if (job.songCount > 1) {
            failureRecord.song_index = job.songIndex;
          }
          if (failure.stack) {
            failureRecord.stack = failure.stack;
          }
          if (runtimeMode.degradedReason) {
            failureRecord.degraded_reason = runtimeMode.degradedReason;
          }

          await queueJsonlWrite(failureFile, [failureRecord as unknown as JsonValue], {
            phase: "classification-failure",
            itemIndex: context.itemIndex,
          });
          emitSongOutcome("song_failed", {
            error: failure.message,
            renderEngine: runtimeMode.renderEngine,
            featureMode: runtimeMode.featureMode,
            retryCount: attemptIndex,
            degraded: runtimeMode.degraded,
          });

          processedSongs += 1;
          featureHealthCheckedFiles += 1;
          if (onProgress && processedSongs % AUTOTAG_PROGRESS_INTERVAL === 0) {
            emitTaggingProgress(songLabel);
          }
          onThreadUpdate?.({
            threadId: context.threadId,
            phase: "tagging",
            status: "idle",
          });
          return;
        }
      }

      if (!extractedFeatures || !finalRuntimeMode) {
        throw new Error(`Classification attempt exhausted without features for ${songLabel}`);
      }

      const autoFilePath = resolveAutoTagFilePath(plan.tagsPath, job.relativePath, plan.classificationDepth);
      const baseKey = toPosixRelative(resolveAutoTagKey(job.relativePath, plan.classificationDepth));
      const key = job.songCount > 1 ? `${baseKey}:${job.songIndex}` : baseKey;

      const intermediate: IntermediateRecord = {
        sid_path: job.posixRelative,
        song_count: job.songCount,
        queue_index: job.queueIndex,
        metadata: job.metadata,
        manual_ratings: manualRatings,
        features: extractedFeatures,
        render_engine: finalRuntimeMode.renderEngine,
        sid_engine: finalRuntimeMode.renderEngine === "wasm" ? resolveClassifyEngine() : null,
        degraded:
          finalRuntimeMode.degraded
          || finalRenderResult?.degraded === true
          || extractedFeatures.featureVariant === "heuristic"
          || extractedFeatures.sidFeatureVariant === "unavailable",
        classification_depth: plan.classificationDepth,
        auto_file_path: autoFilePath,
        auto_key: key,
      };
      if (job.songCount > 1) {
        intermediate.song_index = job.songIndex;
      }

      // Lifecycle: ANALYZING stage — intermediate record placed in buffer for deferred flush
      const analyzingKey = lifecycle.stageStart({ ...lifecycleBase, stage: "ANALYZING" });
      intermediateBuffer.set(context.itemIndex, intermediate);
      featureModeByIntermediateIndex.set(context.itemIndex, finalRuntimeMode.featureMode);
      intermediateFlushChain = intermediateFlushChain.then(flushIntermediate);
      lifecycle.stageEnd(analyzingKey, { ...lifecycleBase, stage: "ANALYZING" });
      // Lifecycle: ANALYZED marker; STARTED end (concurrent processing done for this song)
      const analyzedKey = lifecycle.stageStart({ ...lifecycleBase, stage: "ANALYZED" });
      lifecycle.stageEnd(analyzedKey, { ...lifecycleBase, stage: "ANALYZED" });
      lifecycle.stageEnd(startedKey, { ...lifecycleBase, stage: "STARTED" });

      processedSongs += 1;

      if (onProgress && processedSongs % AUTOTAG_PROGRESS_INTERVAL === 0) {
        emitTaggingProgress(songLabel);
      }
      onThreadUpdate?.({
        threadId: context.threadId,
        phase: "tagging",
        status: "idle"
      });
    }, {
      continueOnError: false,
      getGroupKey: (item) => (item as AutoTagJob).sidFile,
    });

    // Ensure all intermediate records are flushed in deterministic order.
    await intermediateFlushChain;
    await flushIntermediate();
    } else {
      // Resume-only mode: skip Phase 1 and build the rating model from the provided features file.
      await forEachFeatureRecord((resumeRec) => {
        builder.add(resumeRec.features);
        processedSongs += 1;
        featureHealthCheckedFiles += 1;
        if (hasRealisticCompleteFeatureVector(resumeRec.features)) {
          completeFeatureFiles += 1;
        }
      }, { allowMissing: true });
    }
    onProgress?.({
      phase: "rating-model",
      totalFiles,
      processedFiles: processedSongs,
      renderedFiles: renderedFilesCount,
      cachedFiles: cachedFilesCount,
      extractedFiles: extractedFilesCount,
      percentComplete: totalFiles === 0 ? 100 : (processedSongs / totalFiles) * 100,
      elapsedMs: Date.now() - startTime,
      currentFile: "building dataset-normalized rating model",
      ...buildFeatureHealthProgress(),
      ...buildResourceProgress(processedSongs),
    });
    const ratingModelStartedAt = Date.now();
    telemetry.emit({
      event: "rating_model_build_start",
      timestamp: new Date().toISOString(),
      totalFiles,
      extractedFiles: extractedFilesCount,
    });

    // Build dataset-normalized rating model and persist it.
    const ratingModel: DeterministicRatingModel = builder.finalize(renderEngineForRecords);

    // Calibrate the 1-5 rating scale against this corpus's own distribution.
    //
    // The uncalibrated mapping spreads a raw score linearly over five levels, and
    // on a real corpus that collapses: each raw score is a weighted average of
    // sigmoids of clamped z-scores, so levels 1 and 5 require several sigmoids at
    // a joint ~2.4-sigma extreme at once. Measured on HVSC, 3 of 5 levels were
    // ever used and up to 94% of tracks landed on a single level, leaving mood
    // with 0.397 of the 2.322 bits a five-level scale can carry. Quantile
    // breakpoints populate all five levels by construction while preserving the
    // ordering exactly, since the mapping is monotone.
    //
    // This needs the finalized mu/sigma, so it cannot run during the streaming
    // pass -- but the features file is about to be read in full for phase 2
    // anyway, so the extra pass is cheap relative to rendering.
    try {
      const rawScores: Array<{ c: number; e: number; m: number }> = [];
      await forEachFeatureRecord((record) => {
        rawScores.push(computeRawRatingScores(ratingModel, record.features));
      }, { allowMissing: true });
      const quantiles = buildRatingQuantiles(rawScores);
      if (quantiles) {
        ratingModel.ratingQuantiles = quantiles;
        classifyLogger.info(
          `Calibrated rating scale on ${rawScores.length} tracks ` +
            `(e breakpoints ${quantiles.e.map((v) => v.toFixed(4)).join("/")})`
        );
      } else {
        classifyLogger.warn(
          `Only ${rawScores.length} tracks available; need ${MIN_RECORDS_FOR_RATING_QUANTILES} ` +
            `to calibrate the rating scale. Falling back to the uncalibrated mapping, which ` +
            `concentrates most tracks on level 3.`
        );
      }
    } catch (error) {
      classifyLogger.warn(
        `Rating-scale calibration skipped: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    telemetry.emit({
      event: "rating_model_build_complete",
      timestamp: new Date().toISOString(),
      durationMs: Date.now() - ratingModelStartedAt,
      normalizedFeatureCount: Object.keys(ratingModel.features).length,
      totalFiles,
    });
    const ratingModelPath = path.join(
      classifiedPath,
      "rating-models",
      ratingModel.featureSetVersion,
      `${ratingModel.renderEngine}.json`
    );
    await writeCanonicalJsonFile(
      ratingModelPath,
      {
        createdAt: new Date().toISOString(),
        featureSetVersion: ratingModel.featureSetVersion,
        renderEngine: ratingModel.renderEngine,
        features: ratingModel.features,
        // Persisted so the discretisation is inspectable and reproducible: the
        // levels are corpus-relative percentiles, and these are the cut points.
        ratingQuantiles: ratingModel.ratingQuantiles ?? null,
      } as unknown as JsonValue,
      { details: { phase: "rating-model" } }
    );

    // Phase 2: compute ratings (manual + deterministic auto) and emit canonical outputs.
    // If all songs were skipped (e.g. render timeouts), the features file may not exist.
    if (!(await pathExists(featuresJsonlFile))) {
      classifyLogger.warn("No features file found — all songs may have been skipped");
    }
    const nowIso = new Date().toISOString();
    onProgress?.({
      phase: "finalizing",
      totalFiles,
      processedFiles: processedSongs,
      renderedFiles: renderedFilesCount,
      cachedFiles: cachedFilesCount,
      extractedFiles: extractedFilesCount,
      percentComplete: totalFiles === 0 ? 100 : (processedSongs / totalFiles) * 100,
      elapsedMs: Date.now() - startTime,
      currentFile: "writing final classification records",
      ...buildFeatureHealthProgress(),
      ...buildResourceProgress(processedSongs),
    });
    const resultsWriteStartedAt = Date.now();

    // Cache for existing auto-tags.json file content loaded from disk the first time each
    // path is encountered. Subsequent flushes re-use the cached value (already up-to-date
    // because we update it in place after each write).
    const autoTagsFlushCache = new Map<string, Record<string, JsonValue>>();

    await forEachFeatureRecord(async (rec) => {
      const manual = rec.manual_ratings;
      const needsAuto = !manual || hasMissingDimensions(manual);

      // Lifecycle: TAGGING stage (deferred final-pass for this song)
      const deferredSongId = rec.song_index ? `${rec.sid_path}:${rec.song_index}` : rec.sid_path;
      const deferredBase = { songIndex: rec.queue_index, songPath: rec.sid_path, songId: deferredSongId, workerId: 0, threadId: null };
      const taggingKey = lifecycle.stageStart({ ...deferredBase, stage: "TAGGING" });

      let auto: TagRatings | null = null;
      if (needsAuto) {
        if (predictRatingsOverride) {
          const sidFileAbs = path.join(plan.sidPath, rec.sid_path);
          auto = await predictRatingsOverride({
            features: rec.features,
            sidFile: sidFileAbs,
            relativePath: rec.sid_path,
            metadata: rec.metadata,
          });
        } else {
          auto = predictDeterministicRatings(ratingModel, rec.features).ratings;
        }
        predictionsGenerated += 1;
      }

      const combined = combineRatings(manual, auto);
      const { ratings, source } = combined;

      const songKey = rec.song_index ? `${rec.sid_path}:${rec.song_index}` : rec.sid_path;
      if (source === "auto") autoTagged.push(songKey);
      else if (source === "manual") manualEntries.push(songKey);
      else mixedEntries.push(songKey);

      const entry: AutoTagEntry = { ...ratings, source };
      const existingEntries = grouped.get(rec.auto_file_path);
      if (existingEntries) existingEntries.set(rec.auto_key, entry);
      else grouped.set(rec.auto_file_path, new Map([[rec.auto_key, entry]]));

      // Flush auto-tags.json immediately after each song so a crash anywhere in Phase 2
      // preserves the work done so far. On restart with --skip-already-classified the
      // flushed entries are detected and those songs are skipped.
      {
        let base = autoTagsFlushCache.get(rec.auto_file_path);
        if (base === undefined) {
          try {
            base = JSON.parse(await readFile(rec.auto_file_path, "utf8")) as Record<string, JsonValue>;
          } catch {
            base = {};
          }
          autoTagsFlushCache.set(rec.auto_file_path, base);
        }
        // Apply all in-memory entries for this file path on top of the pre-loaded base.
        const allEntriesForFile = grouped.get(rec.auto_file_path)!;
        const flushRecord: Record<string, JsonValue> = { ...base };
        for (const [k, v] of allEntriesForFile) {
          const ed: Record<string, JsonValue> = { e: v.e, m: v.m, c: v.c, source: v.source };
          if (v.p !== undefined) ed.p = v.p;
          flushRecord[k] = ed;
        }
        const sortedFlush = Object.fromEntries(
          Object.entries(flushRecord).sort((a, b) => a[0].localeCompare(b[0]))
        );
        await ensureDir(path.dirname(rec.auto_file_path));
        await writeFile(rec.auto_file_path, stringifyDeterministic(sortedFlush));
        autoTagsFlushCache.set(rec.auto_file_path, sortedFlush);
      }

      const classificationRecord: ClassificationRecord = {
        sid_path: rec.sid_path,
        ratings,
        source,
        classified_at: nowIso,
        render_engine: rec.render_engine,
        features: rec.features as unknown as AudioFeatures,
        vector: buildSimilarityVector(ratingModel, rec.features),
      };
      if (rec.sid_engine) {
        classificationRecord.sid_engine = rec.sid_engine;
      }
      if (rec.song_index) {
        classificationRecord.song_index = rec.song_index;
      }
      if (rec.degraded || rec.features.featureVariant === "heuristic") {
        classificationRecord.degraded = true;
        degradedCount += 1;
      }

      logJsonlPathOnce(jsonlFile);
      await appendCanonicalJsonLines(jsonlFile, [classificationRecord as unknown as JsonValue], {
        details: { phase: "classification" },
      });
      jsonlRecordCount += 1;
      // Lifecycle: TAGGING end; TAGGED and COMPLETED markers
      lifecycle.stageEnd(taggingKey, { ...deferredBase, stage: "TAGGING", extra: { source } });
      const taggedKey = lifecycle.stageStart({ ...deferredBase, stage: "TAGGED" });
      lifecycle.stageEnd(taggedKey, { ...deferredBase, stage: "TAGGED" });
      const completedKey = lifecycle.stageStart({ ...deferredBase, stage: "COMPLETED" });
      const totalDurationMs = typeof songStartTimestamps.get(rec.queue_index) === "number"
        ? Date.now() - (songStartTimestamps.get(rec.queue_index) as number)
        : null;
      lifecycle.stageEnd(completedKey, { ...deferredBase, stage: "COMPLETED", extra: { source, totalDurationMs } });

      const completionRecord: Record<string, JsonValue> = {
        event: "song_complete",
        timestamp: new Date().toISOString(),
        sidPath: rec.sid_path,
        songCount: rec.song_count,
        queueIndex: rec.queue_index,
        source,
        degraded: classificationRecord.degraded ?? false,
        vectorDimensions: classificationRecord.vector?.length ?? 0,
      };
      if (rec.song_index) {
        completionRecord.songIndex = rec.song_index;
      }
      const startedAt = songStartTimestamps.get(rec.queue_index);
      if (typeof startedAt === "number") {
        completionRecord.totalDurationMs = Date.now() - startedAt;
      }
      telemetry.emit(completionRecord);
    }, { allowMissing: true });
    // Lifecycle: run_end
    lifecycle.emitRunEnd();
    telemetry.emit({
      event: "run_complete",
      timestamp: new Date().toISOString(),
      durationMs: Date.now() - startTime,
      resultsWriteDurationMs: Date.now() - resultsWriteStartedAt,
      totalFiles,
      renderedFiles: renderedFilesCount,
      cachedFiles: cachedFilesCount,
      extractedFiles: extractedFilesCount,
      classifiedFiles: jsonlRecordCount,
      skippedAlreadyClassified: skippedAlreadyClassifiedCount,
      renderedFallbackCount,
      metadataOnlyCount,
      failedCount,
      retriedCount,
      degradedCount,
      peakRssMb,
    });
  } finally {
    // Clean up renderer pool
    const pool = rendererPool as WasmRendererPool | null;
    if (pool) {
      await pool.destroy();
    }
    await telemetry.flush();
    await lifecycle.flush();
  }

  if (onProgress && totalFiles > 0) {
    onProgress({
      phase: "finalizing",
      totalFiles,
      processedFiles: processedSongs,
      renderedFiles: renderedFilesCount,
      cachedFiles: cachedFilesCount,
      extractedFiles: extractedFilesCount,
      percentComplete: totalFiles === 0 ? 100 : (processedSongs / totalFiles) * 100,
      elapsedMs: Date.now() - startTime,
      currentFile: "writing final classification records",
      ...buildFeatureHealthProgress(),
      ...buildResourceProgress(processedSongs),
    });
  }

  for (const [autoFilePath, entries] of grouped) {
    // Merge with any entries already on disk that came from previous runs with
    // --skip-already-classified (those songs were omitted from this run's `grouped`
    // map but must not be lost from auto-tags.json).
    let existingOnDisk: Record<string, JsonValue>;
    try {
      existingOnDisk = JSON.parse(await readFile(autoFilePath, "utf8")) as Record<string, JsonValue>;
    } catch {
      existingOnDisk = {};
    }
    const merged: Record<string, JsonValue> = { ...existingOnDisk };
    for (const [key, entry] of entries) {
      const entryData: Record<string, JsonValue> = {
        e: entry.e,
        m: entry.m,
        c: entry.c,
        source: entry.source
      };

      // Include preference rating if present
      if (entry.p !== undefined) {
        entryData.p = entry.p;
      }

      merged[key] = entryData;
    }
    const sortedMerged = Object.fromEntries(
      Object.entries(merged).sort((a, b) => a[0].localeCompare(b[0]))
    );
    await ensureDir(path.dirname(autoFilePath));
    await writeFile(autoFilePath, stringifyDeterministic(sortedMerged));
    tagFiles.push(autoFilePath);
  }

  // Delete WAV files if requested to conserve storage.
  // Uses parallel deletion with concurrency limit for better performance
  let deletedWavCount = 0;
  if (deleteWavAfterClassification && renderedWavFiles.length > 0) {
    classifyLogger.info(`Cleaning up ${renderedWavFiles.length} WAV files after classification...`);
    
    // Delete files in parallel with a concurrency limit
    const DELETION_CONCURRENCY = 10;
    let successCount = 0;
    
    await runConcurrent(
      renderedWavFiles,
      DELETION_CONCURRENCY,
      async (wavFile) => {
        try {
          await rm(wavFile, { force: true });
          // Also delete the hash file if it exists
          const hashFile = `${wavFile}${WAV_HASH_EXTENSION}`;
          await rm(hashFile, { force: true });
          // Trace sidecar is deleted per-song after extraction, but clean up any stragglers.
          await rm(`${wavFile}${SID_TRACE_EXTENSION}`, { force: true });
          await rm(`${wavFile}${WAV_RENDER_SETTINGS_EXTENSION}`, { force: true });
          successCount += 1;
        } catch (error) {
          classifyLogger.warn(`Failed to delete ${wavFile}: ${(error as Error).message}`);
        }
      },
      { continueOnError: true }
    );
    
    deletedWavCount = successCount;
    classifyLogger.info(`Deleted ${deletedWavCount} WAV files`);
  }

  // Flush any pending queued writes (legacy queues used elsewhere)
  if (jsonlFile) {
    await flushWriterQueue(jsonlFile);
  }
  await flushWriterQueue(failureFile);

  const endTime = Date.now();
  const metrics: GenerateAutoTagsMetrics = {
    startTime,
    endTime,
    durationMs: endTime - startTime,
    totalFiles,
    autoTaggedCount: autoTagged.length,
    manualOnlyCount: manualEntries.length,
    mixedCount: mixedEntries.length,
    predictionsGenerated,
    skippedAlreadyClassified: skippedAlreadyClassifiedCount,
    renderedFallbackCount,
    metadataOnlyCount,
    failedCount,
    retriedCount,
    degradedCount,
    peakRssMb,
  };

  return {
    autoTagged,
    manualEntries,
    mixedEntries,
    metadataFiles,
    tagFiles,
    jsonlFile,
    jsonlRecordCount,
    telemetryFile,
    failureFile,
    metrics,
  };
}

/**
 * Options for generating JSONL classification output.
 */
export interface GenerateJsonlOptions {
  /** Feature extractor to use for extracting audio features */
  featureExtractor?: FeatureExtractor;
  /** Rating predictor to use for generating ratings */
  predictRatings?: PredictRatings;
  /** Metadata extractor to use for extracting SID metadata */
  extractMetadata?: ExtractMetadata;
  /** Progress callback */
  onProgress?: AutoTagProgressCallback;
}

/**
 * Result from generating JSONL classification output.
 */
export interface GenerateJsonlResult {
  /** Path to generated JSONL file */
  jsonlFile: string;
  /** Total number of records written */
  recordCount: number;
  /** Time taken in milliseconds */
  durationMs: number;
}

/**
 * Generates JSONL classification output with ratings and features.
 * Outputs one JSON record per line to classified/*.jsonl files.
 * 
 * @param plan - Classification plan with paths and config
 * @param options - Options for feature extraction and rating prediction
 * @returns Result with output file path and metrics
 */
export async function generateJsonlOutput(
  plan: ClassificationPlan,
  options: GenerateJsonlOptions = {}
): Promise<GenerateJsonlResult> {
  const startTime = Date.now();
  const sidFiles = await collectSidFiles(plan.sidPath);
  const extractMetadata = options.extractMetadata ?? defaultExtractMetadata;
  const featureExtractor = options.featureExtractor
    ? options.featureExtractor
    : createStrictHybridFeatureExtractor(defaultFeatureExtractor, defaultSidNativeFeatureExtractor);
  // Use defaultPredictRatings (heuristicPredictRatings) for rating prediction
  const predictRatings = options.predictRatings ?? defaultPredictRatings;
  const onProgress = options.onProgress;

  // Use classifiedPath from config or default to tags path
  const classifiedPath = plan.config.classifiedPath ?? path.join(plan.tagsPath, "classified");
  await ensureDir(classifiedPath);

  // Generate output filename with timestamp
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").split("Z")[0];
  const jsonlFile = path.join(classifiedPath, `classification_${timestamp}.jsonl`);

  // Track record count without accumulating all records in memory
  let recordCount = 0;

  // Collect SID metadata and count total songs using shared utility
  const { sidMetadataCache, totalSongs } = await collectSidMetadataAndSongCount(sidFiles);
  const totalFiles = totalSongs;
  let processedSongs = 0;

  for (const sidFile of sidFiles) {
    const relativePath = resolveRelativeSidPath(plan.sidPath, sidFile);
    const posixRelative = toPosixRelative(relativePath);

    // Load metadata once per SID file
    const metadata = await extractMetadata({
      sidFile,
      relativePath: posixRelative
    });

    // Get song count from parsed metadata
    const fullMetadata = sidMetadataCache.get(sidFile);
    const songCount = fullMetadata?.songs ?? 1;

    // Process each song within the SID file
    for (let songIndex = 1; songIndex <= songCount; songIndex++) {
      // Report progress periodically
      if (onProgress && processedSongs % AUTOTAG_PROGRESS_INTERVAL === 0) {
        onProgress({
          phase: "jsonl",
          totalFiles,
          processedFiles: processedSongs,
          renderedFiles: 0,
          cachedFiles: 0,
          extractedFiles: processedSongs,
          percentComplete: (processedSongs / totalFiles) * 100,
          elapsedMs: Date.now() - startTime,
          currentFile: `${path.basename(sidFile)} [${songIndex}/${songCount}]`,
          featureHealthCheckedFiles: processedSongs,
          completeFeatureFiles: 0,
          completeFeaturePercent: null,
        });
      }

      // Load manual ratings if available
      const manualRecord = await loadManualTagRecord(plan.sidPath, plan.tagsPath, sidFile);

      // Extract features and generate ratings for this song
      const wavPath = resolveWavPath(plan, sidFile, songCount > 1 ? songIndex : undefined);
      let features: AudioFeatures | undefined;
      let ratings: TagRatings;

      if (await pathExists(wavPath)) {
        // Extract features from WAV file
        const rawFeatures = await featureExtractor({
          wavFile: wavPath,
          sidFile,
          songIndex: songCount > 1 ? songIndex : undefined,
          songCount,
        });
        features = rawFeatures as AudioFeatures;

        // If we have manual ratings with all dimensions, use them; otherwise predict
        if (manualRecord && !hasMissingDimensions(manualRecord.ratings)) {
          // All dimensions present, safe to use as TagRatings
          ratings = manualRecord.ratings as TagRatings;
        } else {
          // Generate predictions
          const autoRatings = await predictRatings({
            features: rawFeatures,
            sidFile,
            relativePath: posixRelative,
            metadata
          });
          // Merge with manual ratings if available
          const combined = combineRatings(manualRecord?.ratings ?? null, autoRatings);
          ratings = combined.ratings;
        }
      } else {
        // No WAV file, use manual ratings or defaults
        if (manualRecord && !hasMissingDimensions(manualRecord.ratings)) {
          ratings = manualRecord.ratings as TagRatings;
        } else {
          // Use heuristic prediction based on metadata and song index
          const seed = computeSeed(posixRelative + (metadata.title ?? "") + songIndex.toString());
          ratings = {
            e: clampRating(toRating(seed)),
            m: clampRating(toRating(seed + 1)),
            c: clampRating(toRating(seed + 2))
          };
        }
      }

      // Create classification record with song index
      const record: ClassificationRecord = {
        sid_path: posixRelative,
        ratings
      };

      // Include song index if there are multiple songs
      if (songCount > 1) {
        record.song_index = songIndex;
      }

      // Include features if available
      if (features) {
        record.features = features;
        // Do not compute a perceptual vector here: generateJsonlOutput processes one track at a time
        // so there is no population-level model to normalize against.  A single-sample model has
        // sigma=0 for every feature, which causes buildPerceptualVector to return degenerate 0.5
        // defaults that are not comparable across tracks.  Perceptual vectors are only emitted by
        // generateAutoTags, which builds a shared DeterministicRatingModel over the full corpus
        // before writing any JSONL record.
      }

      // Write record immediately to JSONL file via queue (serialized append)
      logJsonlPathOnce(jsonlFile);
      await queueJsonlWrite(
        jsonlFile,
        [record as unknown as JsonValue],
        {
          recordCount: 1,
          phase: "classification",
          songIndex: songIndex,
          totalSongs: songCount
        }
      );

      recordCount++;
      processedSongs++;
    }
  }

  const endTime = Date.now();
  return {
    jsonlFile,
    recordCount,
    durationMs: endTime - startTime
  };
}

function computeSeed(value: string): number {
  let seed = 0;
  for (let index = 0; index < value.length; index += 1) {
    seed = (seed * 31 + value.charCodeAt(index)) % 1_000_000;
  }
  return seed;
}

function toRating(seed: number): number {
  const value = ((Math.floor(seed) % 5) + 5) % 5;
  return value + 1;
}

export const heuristicFeatureExtractor: FeatureExtractor = async ({ wavFile, sidFile }) => {
  const [wavStats, sidStats] = await Promise.all([stat(wavFile), stat(sidFile)]);
  const baseName = path.basename(sidFile);
  return {
    wavBytes: wavStats.size,
    sidBytes: sidStats.size,
    nameSeed: computeSeed(baseName)
  } satisfies FeatureVector;
};

export const heuristicPredictRatings: PredictRatings = async ({
  features,
  relativePath,
  metadata
}) => {
  const baseSeed = computeSeed(relativePath + (metadata.title ?? ""));
  const wavBytes = typeof features.wavBytes === "number" ? features.wavBytes : 0;
  const sidBytes = typeof features.sidBytes === "number" ? features.sidBytes : 0;
  const nameSeed = typeof features.nameSeed === "number" ? features.nameSeed : 0;
  const tempoSeed = baseSeed + wavBytes;
  const moodSeed = baseSeed + (metadata.author ? computeSeed(metadata.author) : 0);
  const complexitySeed = baseSeed + sidBytes + nameSeed;

  return {
    e: clampRating(toRating(tempoSeed)),
    m: clampRating(toRating(moodSeed)),
    c: clampRating(toRating(complexitySeed))
  };
};

export function __setClassifyTestOverrides(overrides?: {
  parseSidFile?: typeof parseSidFile;
  createEngine?: EngineFactory;
}): void {
  parseSidFileImpl = overrides?.parseSidFile ?? parseSidFile;
  setEngineFactoryOverride(overrides?.createEngine ?? null);
}

export function __resetClassifyWarningState(): void {
  degradedSidplayfpCliWarningEmitted = false;
}

export function __setClassifyWarningHook(hook?: (message: string) => void): void {
  classifyWarningHook = hook ?? null;
}

// Re-export Essentia.js and TensorFlow.js implementations
export { essentiaFeatureExtractor, setUseWorkerPool, FEATURE_EXTRACTION_SAMPLE_RATE, validateWavHeader, checkEssentiaAvailability, isEssentiaAvailable, type WavHeaderValidation } from "./essentia-features.js";
export { 
  FeatureExtractionPool, 
  getFeatureExtractionPool, 
  destroyFeatureExtractionPool 
} from "./feature-extraction-pool.js";
export {
  tfjsPredictRatings,
  tfjsPredictRatingsWithConfidence,
  disposeModel,
  createModel,
  loadModel,
  saveModel,
  loadFeatureStats,
  saveFeatureStats,
  loadModelMetadata,
  saveModelMetadata,
  computeFeatureStats,
  trainOnFeedback,
  evaluateModel,
  getModelPath,
  MODEL_VERSION,
  FEATURE_SET_VERSION,
  EXPECTED_FEATURES,
  type FeatureStats,
  type ModelMetadata,
  type TrainingSummary,
  type TrainOptions
} from "./tfjs-predictor.js";

// Re-export JSONL writer queue utilities
export {
  queueJsonlWrite,
  getWriterQueueStats,
  getAllWriterQueueStats,
  flushWriterQueue,
  clearWriterQueues,
  logJsonlPathOnce,
  clearLoggedPaths,
} from "./jsonl-writer-queue.js";

// Re-export state machine types and utilities
export {
  HEARTBEAT_CONFIG,
  RETRY_CONFIG,
  createThreadCounters,
  createGlobalCounters,
  isRecoverableError,
  createClassifyError,
  calculateBackoffDelay,
  getMaxRetries,
  withRetry,
  type ClassifyPhase,
  type WorkerPhase,
  type ThreadStatus,
  type ErrorType,
  type ClassifyError,
  type StructuredThreadUpdate,
  type ThreadCounters,
  type ClassifyProgressSnapshot,
  type ThreadStatusSnapshot,
  type GlobalCounters,
  type PhaseTransitionLog,
  type PhaseCompletionLog,
  type WorkerMessage,
} from "./types/state-machine.js";

// Re-export classification metrics utilities
export {
  incrementCounter,
  recordTimer,
  setGauge,
  getMetrics,
  resetMetrics,
  formatPrometheusMetrics,
  METRIC_NAMES,
  type Counter,
  type Timer,
  type Gauge,
  type ClassificationMetrics,
} from "./classify-metrics.js";

// Re-export the WAV cache sidecar writer and the SID emulation resolver.
//
// Exported so a test fixture that has to look like a cache hit can call the same writer
// the renderer does, rather than hand-building the sidecar. A hand-built copy stops
// matching the moment the sidecar version changes, which turns a deliberate cache
// invalidation into an unexplained end-to-end failure.
export {
  getWavRenderSettingsSidecarPath,
  readWavRenderSettingsSidecar,
  writeWavRenderSettingsSidecar,
  WAV_RENDER_SETTINGS_EXTENSION,
  type WavRenderSettingsSidecar,
} from "./wav-render-settings.js";
export { resolveClassifyEngine, CLASSIFY_DEFAULT_SID_ENGINE } from "./render/engine-factory.js";

// Re-export classification telemetry utilities
export {
  ClassificationTelemetryLogger,
  SongLifecycleLogger,
  resolveClassificationRunContext,
  type ClassificationStage,
  type StageEventType,
  type StageEventParams,
} from "./classification-telemetry.js";
