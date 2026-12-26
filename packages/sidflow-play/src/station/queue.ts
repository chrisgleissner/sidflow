import path from "node:path";
import {
  compareUtf8Bytewise,
  cosineSimilarity,
  openSqliteSimilarityDataset,
  openLiteSimilarityDataset,
  openTinySimilarityDataset,
  pathExists,
  type SidFileMetadata,
  type SimilarityDataset,
  type SimilarityExportRecommendation,
} from "@sidflow/common";
import type {
  ExportDatabaseInfo,
  MetadataResolver,
  ResolvedStationSimilarityFormat,
  StationTrackDetails,
  StationTrackRow,
  StationRuntime,
} from "./types.js";
import { extractYear, isTrackLongEnough, resolveTrackDurationMs } from "./formatting.js";
import { buildIntentModel, interleaveClusterResults, type IntentModel } from "./intent.js";

const DEFAULT_MIN_SIMILARITY = 0.75;
const COLD_START_MIN_SIMILARITY = 0.82;
const MAX_RATING_DEVIATION = 1.5;

/** C3: Minimum similarity floor (hard), regardless of adventure setting. */
const ADVENTURE_HARD_FLOOR = 0.50;
/** C3: Base minimum similarity at adventure=0. */
const ADVENTURE_BASE_SIM = 0.82;
/** C3: How much each adventure unit relaxes the threshold. */
const ADVENTURE_STEP = 0.03;
/** C3: Fraction of station slots filled from top-similarity candidates (exploitation). */
const EXPLOIT_FRACTION = 0.70;
/** C3: Width of the exploration band above min_sim. */
const EXPLORE_BAND_WIDTH = 0.10;
const RECOMMENDATION_SCORE_PRECISION = 1_000_000_000_000;
const MIN_RECOMMENDATION_MULTIPLIER = 40;

/**
 * C3: Compute the adventure-adjusted minimum similarity threshold.
 * min_sim = max(ADVENTURE_HARD_FLOOR, ADVENTURE_BASE_SIM - adventure * ADVENTURE_STEP)
 */
export function computeAdventureMinSimilarity(adventure: number): number {
  return Math.max(ADVENTURE_HARD_FLOOR, ADVENTURE_BASE_SIM - adventure * ADVENTURE_STEP);
}

export function buildStationSongKey(track: Pick<StationTrackRow, "sid_path" | "song_index">): string {
  return `${track.sid_path}#${track.song_index}`;
}

/**
 * Prefer one subsong per SID file, relaxing only as far as needed to fill the
 * station.
 *
 * Subsongs of one tune are near-identical by every similarity measure, so an
 * unconstrained neighbour list stacks them: measured on a held-out slice of the
 * development corpus, 59.4% of 20-track stations contained a repeated file, 2.57
 * of the 20 slots were duplicates on average, and the worst case put **14 of 20
 * slots on a single tune**. A station that plays one tune fourteen times is broken
 * from the listener's side however good its retrieval metric looks — and the metric
 * cannot see it, because it already excludes same-file siblings of the SEED and so
 * never counts duplicates among the neighbours.
 *
 * The cap is soft rather than absolute. A hard limit of one would starve stations
 * built from a sparse corner of the corpus, and the station refuses to build below
 * a minimum size, so it is better to serve a listener a second subsong than an
 * error. Candidates arrive in descending score order, so keeping the first
 * occurrences keeps the best-matching subsong of each tune.
 */
export function limitCandidatesPerFile<T extends Pick<StationTrackRow, "sid_path">>(
  candidates: T[],
  target: number,
): T[] {
  for (const cap of [1, 2, 3]) {
    const counts = new Map<string, number>();
    const kept: T[] = [];
    for (const candidate of candidates) {
      const seen = counts.get(candidate.sid_path) ?? 0;
      if (seen >= cap) {
        continue;
      }
      counts.set(candidate.sid_path, seen + 1);
      kept.push(candidate);
    }
    if (kept.length >= target) {
      return kept;
    }
  }
  return candidates;
}

function dedupeQueueBySongKey<T extends Pick<StationTrackRow, "sid_path" | "song_index">>(tracks: T[]): T[] {
  const seen = new Set<string>();
  const deduped: T[] = [];
  for (const track of tracks) {
    const key = buildStationSongKey(track);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(track);
  }
  return deduped;
}

export type StationSimilarityDatasetHandle = SimilarityDataset;

export async function openStationSimilarityDataset(
  dbPath: string,
  format: ResolvedStationSimilarityFormat,
  hvscRoot: string,
): Promise<StationSimilarityDatasetHandle> {
  if (format === "sqlite") {
    return openSqliteSimilarityDataset(dbPath);
  }
  if (format === "lite") {
    return await openLiteSimilarityDataset(dbPath);
  }
  return await openTinySimilarityDataset(dbPath, { hvscRoot });
}

export function inspectExportDatabase(datasetHandle: StationSimilarityDatasetHandle): ExportDatabaseInfo {
  return {
    trackCount: datasetHandle.info.trackCount,
    hasTrackIdentity: datasetHandle.info.hasTrackIdentity,
    hasVectorData: datasetHandle.info.hasVectorData,
  };
}

export function readRandomTracksExcluding(
  datasetHandle: StationSimilarityDatasetHandle,
  limit: number,
  excludedTrackIds: Iterable<string>,
  random?: () => number,
): StationTrackRow[] {
  return datasetHandle.readRandomTracksExcluding(limit, excludedTrackIds, random) as StationTrackRow[];
}

export function readTrackRowsByIds(datasetHandle: StationSimilarityDatasetHandle, trackIds: string[]): Map<string, StationTrackRow> {
  if (trackIds.length === 0) {
    return new Map();
  }

  return datasetHandle.resolveTracks(trackIds) as Map<string, StationTrackRow>;
}

function readTrackRowById(datasetHandle: StationSimilarityDatasetHandle, trackId: string): StationTrackRow | null {
  return datasetHandle.resolveTrack(trackId) as StationTrackRow | null;
}

function readTrackVectorsByIds(datasetHandle: StationSimilarityDatasetHandle, trackIds: string[]): Map<string, number[]> {
  if (trackIds.length === 0) {
    return new Map();
  }

  return datasetHandle.getTrackVectors(trackIds);
}

export function buildWeightsByTrackId(ratings: Map<string, number>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [trackId, rating] of ratings) {
    if (rating >= 5) {
      result[trackId] = 3;
      continue;
    }
    if (rating >= 4) {
      result[trackId] = 2;
      continue;
    }
    if (rating >= 3) {
      result[trackId] = 1;
      continue;
    }
    if (rating >= 2) {
      result[trackId] = 0.3;
      continue;
    }
    result[trackId] = 0.1;
  }
  return result;
}

function resolveMinimumSimilarity(ratings: Map<string, number>, adventure?: number): number {
  // C3: If adventure is given, use radius-expansion formula
  if (adventure !== undefined) {
    return computeAdventureMinSimilarity(adventure);
  }
  // Phase A fallback: cold-start vs default
  return ratings.size < 10 ? COLD_START_MIN_SIMILARITY : DEFAULT_MIN_SIMILARITY;
}

function buildWeightedRatingCentroid(rows: StationTrackRow[], weightsByTrackId: Record<string, number>): Pick<StationTrackRow, "e" | "m" | "c"> | null {
  if (rows.length === 0) {
    return null;
  }

  let totalWeight = 0;
  let energy = 0;
  let mood = 0;
  let complexity = 0;
  for (const row of rows) {
    const weight = weightsByTrackId[row.track_id] ?? 1;
    totalWeight += weight;
    energy += row.e * weight;
    mood += row.m * weight;
    complexity += row.c * weight;
  }

  if (totalWeight <= 0) {
    return null;
  }

  return {
    e: energy / totalWeight,
    m: mood / totalWeight,
    c: complexity / totalWeight,
  };
}

function passesDeviationFilter(
  candidate: Pick<StationTrackRow, "e" | "m" | "c">,
  centroid: Pick<StationTrackRow, "e" | "m" | "c"> | null,
): boolean {
  if (!centroid) {
    return true;
  }

  return Math.abs(candidate.e - centroid.e) <= MAX_RATING_DEVIATION
    && Math.abs(candidate.m - centroid.m) <= MAX_RATING_DEVIATION
    && Math.abs(candidate.c - centroid.c) <= MAX_RATING_DEVIATION;
}

function pickFavoriteTrackIds(ratings: Map<string, number>): string[] {
  const ordered = [...ratings.entries()].sort((left, right) => right[1] - left[1]);
  const loved = ordered.filter(([, rating]) => rating >= 4).map(([trackId]) => trackId);
  if (loved.length > 0) {
    return loved;
  }
  const liked = ordered.filter(([, rating]) => rating >= 3).map(([trackId]) => trackId);
  if (liked.length > 0) {
    return liked;
  }
  const fallback = ordered.find(([, rating]) => rating > 0);
  return fallback ? [fallback[0]] : [];
}

export function deriveStationBucketKey(sidPath: string): string {
  const segments = sidPath.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) {
    return sidPath;
  }

  const first = segments[0]!;
  const second = segments[1];
  if (["DEMOS", "GAMES", "MUSICIANS"].includes(first.toUpperCase()) && second) {
    return `${first}/${second}`;
  }
  return first;
}

function compareRecommendationByScoreThenTrackId(
  left: Pick<SimilarityExportRecommendation, "score" | "track_id" | "rank">,
  right: Pick<SimilarityExportRecommendation, "score" | "track_id" | "rank">,
): number {
  // The same tie-break the exports apply. Locale collation here would order equal-score
  // recommendations differently from the artifact they came out of, which is exactly what
  // the lite-against-full convergence audit compares.
  return stableRecommendationScore(right.score) - stableRecommendationScore(left.score)
    || compareUtf8Bytewise(left.track_id, right.track_id)
    || left.rank - right.rank;
}

function stableRecommendationScore(score: number): number {
  return Math.round(score * RECOMMENDATION_SCORE_PRECISION) / RECOMMENDATION_SCORE_PRECISION;
}

export function chooseStationTracks(
  recommendations: SimilarityExportRecommendation[],
  stationSize: number,
  adventure: number,
  random: () => number,
): SimilarityExportRecommendation[] {
  if (recommendations.length <= stationSize) {
    return recommendations;
  }

  // C3: Adventure radius expansion — split into exploit (top 70%) and explore (boundary band 30%)
  const minSim = computeAdventureMinSimilarity(adventure);
  const exploitCount = Math.max(1, Math.round(stationSize * EXPLOIT_FRACTION));
  const exploreCount = stationSize - exploitCount;

  const sorted = [...recommendations].sort(compareRecommendationByScoreThenTrackId);

  // Exploitation pool: all candidates above min_sim + explore_band_width (top similarity)
  const exploitPool = sorted.filter((r) => r.score > minSim + EXPLORE_BAND_WIDTH);
  // Exploration band: candidates between [min_sim, min_sim + explore_band_width]
  const explorePool = sorted.filter((r) => r.score >= minSim && r.score <= minSim + EXPLORE_BAND_WIDTH);

  // If exploit pool is too small, fold all candidates into it
  const useExploitExplore = exploitPool.length >= exploitCount && explorePool.length > 0;

  const chosen: SimilarityExportRecommendation[] = [];
  const used = new Set<string>();
  const bucketCounts = new Map<string, number>();

  function pickFromPoolBucketDiversified(pool: SimilarityExportRecommendation[], targetCount: number, weighted: boolean): void {
    const candidatesByBucket = new Map<string, SimilarityExportRecommendation[]>();
    for (const rec of pool) {
      if (used.has(rec.track_id)) continue;
      const key = deriveStationBucketKey(rec.sid_path);
      const arr = candidatesByBucket.get(key) ?? [];
      arr.push(rec);
      candidatesByBucket.set(key, arr);
    }

    const bestScore = stableRecommendationScore(pool[0]?.score ?? 0);
    const worstScore = stableRecommendationScore(pool[pool.length - 1]?.score ?? bestScore);

    for (let index = 0; index < targetCount; index++) {
      const bucketEntries = [...candidatesByBucket.entries()].filter(([, cands]) => cands.some((e) => !used.has(e.track_id)));
      if (bucketEntries.length === 0) break;

      const minBucketCount = Math.min(...bucketEntries.map(([key]) => bucketCounts.get(key) ?? 0));
      const eligibleBuckets = bucketEntries.filter(([key]) => (bucketCounts.get(key) ?? 0) === minBucketCount);

      const weightedBuckets = eligibleBuckets.map(([key, cands]) => {
        const next = cands.find((e) => !used.has(e.track_id));
        let w: number;
        if (!weighted || !next || bestScore === worstScore) {
          w = 1;
        } else {
          const norm = Math.max(
            0,
            Math.min(1, (stableRecommendationScore(next.score) - worstScore) / (bestScore - worstScore)),
          );
          w = Math.max(0.0001, Math.pow(0.05 + norm * 0.95, 2));
        }
        return { key, cands, w };
      });

      const totalW = weightedBuckets.reduce((s, b) => s + b.w, 0);
      let cursor = random() * totalW;
      let selBucket = weightedBuckets[weightedBuckets.length - 1]!;
      for (const b of weightedBuckets) {
        cursor -= b.w;
        if (cursor <= 0) { selBucket = b; break; }
      }

      const available = selBucket.cands.filter((e) => !used.has(e.track_id));
      if (available.length === 0) continue;

      // In explore band: uniform random pick; in exploit: score-weighted pick
      let pick: SimilarityExportRecommendation;
      if (!weighted) {
        pick = available[Math.floor(random() * available.length)]!;
      } else {
        const totalScore = available.reduce((sum, entry) => {
          return sum + Math.max(0.0001, stableRecommendationScore(entry.score));
        }, 0);
        let sc = random() * totalScore;
        pick = available[available.length - 1]!;
        for (const e of available) {
          sc -= Math.max(0.0001, stableRecommendationScore(e.score));
          if (sc <= 0) { pick = e; break; }
        }
      }

      chosen.push(pick);
      used.add(pick.track_id);
      bucketCounts.set(selBucket.key, (bucketCounts.get(selBucket.key) ?? 0) + 1);
    }
  }

  if (useExploitExplore) {
    pickFromPoolBucketDiversified(exploitPool, exploitCount, true);
    pickFromPoolBucketDiversified(explorePool, exploreCount, false);
  } else {
    // Fallback: prefer tracks at or above minSim; only widen to the full
    // sorted list when we cannot fill stationSize from the qualified pool.
    const filteredFallback = sorted.filter((r) => r.score >= minSim);
    const pool = filteredFallback.length >= stationSize ? filteredFallback : sorted;
    pickFromPoolBucketDiversified(pool, stationSize, true);
  }

  return chosen;
}

export function orderStationTracksByFlow(
  recommendations: SimilarityExportRecommendation[],
  vectorsByTrackId: Map<string, number[]>,
  adventure: number,
  random: () => number,
  vectorWeights?: readonly number[] | null,
): SimilarityExportRecommendation[] {
  if (recommendations.length <= 2) {
    return [...recommendations];
  }

  const inputOrderByTrackId = new Map(recommendations.map((recommendation, index) => [recommendation.track_id, index]));
  const remaining = [...recommendations].sort(
    (left, right) => stableRecommendationScore(right.score) - stableRecommendationScore(left.score)
      || (inputOrderByTrackId.get(left.track_id) ?? Number.MAX_SAFE_INTEGER)
        - (inputOrderByTrackId.get(right.track_id) ?? Number.MAX_SAFE_INTEGER),
  );
  const ordered = [remaining.shift()!];
  const shortlistSize = Math.max(1, Math.min(remaining.length, 1 + Math.floor(adventure / 2)));

  while (remaining.length > 0) {
    const previous = ordered[ordered.length - 1]!;
    const previousVector = vectorsByTrackId.get(previous.track_id);
    const scored = remaining
      .map((candidate) => {
        const candidateVector = vectorsByTrackId.get(candidate.track_id);
        const continuity = previousVector && candidateVector
          ? cosineSimilarity(previousVector, candidateVector, vectorWeights)
          : candidate.score;
        const blended = (continuity * 0.72) + (stableRecommendationScore(candidate.score) * 0.28);
        return { blended, candidate };
      })
      .sort(
        (left, right) => stableRecommendationScore(right.blended) - stableRecommendationScore(left.blended)
          || stableRecommendationScore(right.candidate.score) - stableRecommendationScore(left.candidate.score)
          || (inputOrderByTrackId.get(left.candidate.track_id) ?? Number.MAX_SAFE_INTEGER)
            - (inputOrderByTrackId.get(right.candidate.track_id) ?? Number.MAX_SAFE_INTEGER),
      );

    const picked = scored[Math.min(scored.length - 1, Math.floor(random() * Math.min(scored.length, shortlistSize)))]!.candidate;
    ordered.push(picked);
    remaining.splice(remaining.findIndex((entry) => entry.track_id === picked.track_id), 1);
  }

  return ordered;
}

export function summarizeRatingAnchors(ratings: Map<string, number>): { excluded: number; positive: number; strong: number } {
  let excluded = 0;
  let positive = 0;
  let strong = 0;
  for (const rating of ratings.values()) {
    if (rating <= 2) {
      excluded += 1;
    }
    if (rating >= 3) {
      positive += 1;
    }
    if (rating >= 4) {
      strong += 1;
    }
  }
  return { excluded, positive, strong };
}

async function resolvePlayableSidPath(hvscRoot: string, sidPath: string): Promise<string> {
  const candidates = [
    path.resolve(hvscRoot, sidPath),
    path.resolve(hvscRoot, "C64Music", sidPath),
    path.resolve(hvscRoot, "update", sidPath),
  ];

  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }

  throw new Error(`SID file not found under ${hvscRoot}: ${sidPath}`);
}

export async function resolveTrackDetails(
  track: StationTrackRow,
  hvscRoot: string,
  runtime: MetadataResolver,
  cache: Map<string, Promise<{ metadata?: SidFileMetadata; durationMs?: number }>>,
): Promise<StationTrackDetails> {
  const absolutePath = await resolvePlayableSidPath(hvscRoot, track.sid_path);

  if (!cache.has(track.sid_path)) {
    cache.set(
      track.sid_path,
      (async () => {
        try {
          const metadata = await runtime.parseSidFile(absolutePath);
          const durationMs = await runtime.lookupSongDurationMs(absolutePath, hvscRoot, track.song_index, hvscRoot);
          return { metadata, durationMs };
        } catch {
          return {};
        }
      })(),
    );
  }

  const resolved = await cache.get(track.sid_path)!;
  const metadata = resolved.metadata;
  return {
    ...track,
    absolutePath,
    title: metadata?.title ?? path.basename(track.sid_path),
    author: metadata?.author ?? "",
    released: metadata?.released ?? "",
    year: metadata ? extractYear(metadata.released) : undefined,
    durationMs: resolved.durationMs,
    songs: metadata?.songs,
  };
}

export async function buildStationQueue(
  datasetHandle: StationSimilarityDatasetHandle,
  hvscRoot: string,
  ratings: Map<string, number>,
  stationSize: number,
  adventure: number,
  minDurationSeconds: number,
  runtime: StationRuntime,
  metadataCache: Map<string, Promise<{ metadata?: SidFileMetadata; durationMs?: number }>>,
): Promise<StationTrackDetails[]> {
  const favoriteTrackIds = pickFavoriteTrackIds(ratings);
  if (favoriteTrackIds.length === 0) {
    return [];
  }

  const weightsByTrackId = buildWeightsByTrackId(ratings);
  const favoriteRows = [...readTrackRowsByIds(datasetHandle, favoriteTrackIds).values()];
  const ratingCentroid = buildWeightedRatingCentroid(favoriteRows, weightsByTrackId);

  // C3: Use adventure-radius-expansion min_sim
  const minSimilarity = computeAdventureMinSimilarity(adventure);

  const excludeTrackIds = [...ratings.entries()].filter(([, rating]) => rating <= 2).map(([trackId]) => trackId);

  // Exclude the seed's FILE, not just the seed track.
  //
  // `recommendFromFavorites` drops the favourites themselves, by track id, which leaves
  // their sibling subsongs eligible. Measured across the full export's 2,196,700 neighbour
  // rows, the rank-1 neighbour is a different subsong of the SAME .sid file for 14.4% of
  // seeds — far above the 1.44 subsongs-per-file base rate — and 905 seeds have all 25
  // neighbours from their own file. Subsongs of one tune are frequently near-identical
  // variants, so a station that opens with the next subtune of the tune you just liked is
  // a poor listening result even though the metric considers it a perfect match.
  //
  // `limitCandidatesPerFile` below caps repetition AMONG candidates, but it cannot see
  // this: the favourite is not in the candidate list, so its sibling arrives as the first
  // occurrence of that file and is kept.
  const favoriteSidPaths = new Set(favoriteRows.map((row) => row.sid_path));

  // C1: Build intent model to detect multi-cluster preferences
  const favoriteVectors = readTrackVectorsByIds(datasetHandle, favoriteTrackIds);
  const weightsMap = new Map<string, number>(Object.entries(weightsByTrackId));
  const intentModel: IntentModel = buildIntentModel(favoriteTrackIds, favoriteVectors, weightsMap);

  const recommendationLimitFloor = Math.max(
    stationSize * (3 + adventure),
    stationSize + 128,
    stationSize * MIN_RECOMMENDATION_MULTIPLIER,
  );
  let recommendationLimit = recommendationLimitFloor;
  let details: StationTrackDetails[] = [];
  let previousCandidateCount = -1;

  for (let attempt = 0; attempt < 6; attempt += 1) {
    let candidates: SimilarityExportRecommendation[];

    if (intentModel.multiCluster) {
      // C1: Multi-centroid — fetch per cluster then interleave
      const halfLimit = Math.max(1, Math.floor(recommendationLimit / 2));
      const clusterCandidatesA = datasetHandle.recommendFromFavorites({
        favoriteTrackIds: intentModel.clusters[0]!.trackIds,
        excludeTrackIds,
        weightsByTrackId: Object.fromEntries(intentModel.clusters[0]!.trackIds.map((id, i) => [id, intentModel.clusters[0]!.weights[i] ?? 1])),
        limit: halfLimit,
      });
      const clusterCandidatesB = datasetHandle.recommendFromFavorites({
        favoriteTrackIds: intentModel.clusters[1]!.trackIds,
        excludeTrackIds,
        weightsByTrackId: Object.fromEntries(intentModel.clusters[1]!.trackIds.map((id, i) => [id, intentModel.clusters[1]!.weights[i] ?? 1])),
        limit: halfLimit,
      });
      // Interleave cluster results then dedupe by track_id
      const interleaved = interleaveClusterResults(clusterCandidatesA, clusterCandidatesB);
      const seenIds = new Set<string>();
      candidates = [];
      for (const c of interleaved) {
        if (!seenIds.has(c.track_id)) {
          seenIds.add(c.track_id);
          candidates.push(c);
        }
      }
    } else {
      candidates = datasetHandle.recommendFromFavorites({
        favoriteTrackIds,
        excludeTrackIds,
        weightsByTrackId,
        limit: recommendationLimit,
      });
    }

    if (candidates.length === previousCandidateCount) {
      break;
    }
    previousCandidateCount = candidates.length;

    const detailByTrackId = new Map<string, StationTrackDetails>();
    const filteredCandidates: SimilarityExportRecommendation[] = [];
    for (const recommendation of candidates) {
      if (recommendation.score < minSimilarity) {
        continue;
      }
      const row = readTrackRowById(datasetHandle, recommendation.track_id);
      if (!row) {
        continue;
      }
      if (favoriteSidPaths.has(row.sid_path)) {
        continue;
      }
      if (!passesDeviationFilter(row, ratingCentroid)) {
        continue;
      }
      const detail = await resolveTrackDetails(row, hvscRoot, runtime, metadataCache);
      if (!isTrackLongEnough(detail, minDurationSeconds)) {
        continue;
      }
      detailByTrackId.set(detail.track_id, detail);
      filteredCandidates.push(recommendation);
    }

    const chosen = chooseStationTracks(
      limitCandidatesPerFile(dedupeQueueBySongKey(filteredCandidates), stationSize),
      stationSize,
      adventure,
      runtime.random,
    );
    const orderedChosen = orderStationTracksByFlow(
      chosen,
      readTrackVectorsByIds(datasetHandle, chosen.map((recommendation) => recommendation.track_id)),
      adventure,
      runtime.random,
      datasetHandle.info.vectorWeights ?? null,
    );
    const nextDetails: StationTrackDetails[] = [];
    for (const recommendation of orderedChosen) {
      const detail = detailByTrackId.get(recommendation.track_id);
      if (detail) {
        nextDetails.push(detail);
      }
    }

    const uniqueNextDetails = dedupeQueueBySongKey(nextDetails);
    if (uniqueNextDetails.length > details.length) {
      details = uniqueNextDetails;
    }
    if (details.length >= stationSize || candidates.length < recommendationLimit) {
      break;
    }
    recommendationLimit = Math.max(recommendationLimit + stationSize, recommendationLimit * 2);
  }

  return dedupeQueueBySongKey(details);
}

export function mergeQueueKeepingCurrent(
  current: StationTrackDetails,
  rebuilt: StationTrackDetails[],
  currentIndex: number,
  pinCurrent = true,
): { queue: StationTrackDetails[]; index: number } {
  const deduped = dedupeQueueBySongKey(rebuilt.filter((track) => track.track_id !== current.track_id));
  if (!pinCurrent) {
    if (deduped.length === 0) {
      return { queue: [], index: 0 };
    }
    return { queue: deduped, index: Math.max(0, Math.min(currentIndex, deduped.length - 1)) };
  }
  const nextIndex = Math.min(currentIndex, deduped.length);
  deduped.splice(nextIndex, 0, current);
  return { queue: dedupeQueueBySongKey(deduped), index: nextIndex };
}

export function shuffleQueueKeepingCurrent(
  queue: StationTrackDetails[],
  currentIndex: number,
  random: () => number,
): StationTrackDetails[] {
  if (queue.length <= 2) {
    return dedupeQueueBySongKey([...queue]);
  }

  const current = queue[currentIndex]!;
  const tail = dedupeQueueBySongKey([...queue.slice(0, currentIndex), ...queue.slice(currentIndex + 1)]);
  for (let index = tail.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    const next = tail[index]!;
    tail[index] = tail[swapIndex]!;
    tail[swapIndex] = next;
  }
  return dedupeQueueBySongKey([current, ...tail]);
}

export function sumPlaylistDurationMs(queue: StationTrackDetails[]): number {
  return queue.reduce((total, track) => total + resolveTrackDurationMs(track), 0);
}

export function resolvePlaylistPositionMs(
  queue: StationTrackDetails[],
  currentIndex: number,
  currentElapsedMs: number,
): number {
  const beforeCurrent = queue.slice(0, currentIndex).reduce((total, track) => total + resolveTrackDurationMs(track), 0);
  return beforeCurrent + Math.max(0, Math.min(currentElapsedMs, resolveTrackDurationMs(queue[currentIndex] ?? queue[0]!)));
}
