import { PERCEPTUAL_VECTOR_NAMES, PUBLISHED_SIMILARITY_VECTOR_NAMES } from "./similarity-vector-layout.js";

export const PERCEPTUAL_VECTOR_DIMENSIONS = PERCEPTUAL_VECTOR_NAMES.length;
export const LEGACY_RATINGS_VECTOR_MAX_DIMENSIONS = 4;

export const PERCEPTUAL_VECTOR_WEIGHTS = [
  1.1, 1.1, 1.2, 1.0, 1.0, 0.9, 0.9, 0.9,
  1.0, 0.9, 0.8, 1.1, 1.2, 1.2, 1.1, 0.8,
  0.8, 0.9, 0.9, 1.0, 0.9, 0.9, 0.7, 0.7,
] as const;

export const SIMILARITY_VECTOR_DIMENSIONS = PUBLISHED_SIMILARITY_VECTOR_NAMES.length;
export const SIMILARITY_VECTOR_WEIGHTS: readonly number[] = PUBLISHED_SIMILARITY_VECTOR_NAMES.map(() => 1);

export function weightsForDimensions(dimensions: number): readonly number[] | null {
  switch (dimensions) {
    case PERCEPTUAL_VECTOR_DIMENSIONS: return PERCEPTUAL_VECTOR_WEIGHTS;
    case SIMILARITY_VECTOR_DIMENSIONS: return SIMILARITY_VECTOR_WEIGHTS;
    default: return null;
  }
}

interface VectorMetric {
  vector_dimensions: number;
  similarity_metric?: string;
  vector_weights?: readonly number[];
}

export function readVectorWeights(
  metric: VectorMetric | null,
  dimensions = metric?.vector_dimensions,
): readonly number[] | null {
  if (!metric?.similarity_metric) {
    return null;
  }
  if (!Number.isInteger(dimensions) || dimensions !== metric.vector_dimensions || metric.vector_dimensions < 0) {
    throw new Error("Similarity manifest does not match the vector dimensions.");
  }
  if (metric.similarity_metric === "cosine") {
    return null;
  }
  const weights = metric.vector_weights;
  if (metric.similarity_metric !== "weighted-cosine" || !Array.isArray(weights)
    || weights.length !== dimensions || weights.some((weight) => !Number.isFinite(weight) || weight < 0)
    || !weights.some((weight) => weight > 0)) {
    throw new Error("Invalid similarity metric or vector weights in the manifest.");
  }
  return weights;
}

export function cosineSimilarity(left: number[], right: number[], weights?: readonly number[] | null): number {
  const dimensions = Math.min(left.length, right.length);
  if (dimensions <= 0) {
    return 0;
  }
  const appliedWeights = weights === undefined ? weightsForDimensions(dimensions) : weights;

  let dotProduct = 0;
  let leftNorm = 0;
  let rightNorm = 0;

  for (let index = 0; index < dimensions; index += 1) {
    const weight = appliedWeights?.[index] ?? 1;
    const leftValue = left[index] ?? 0;
    const rightValue = right[index] ?? 0;
    dotProduct += weight * leftValue * rightValue;
    leftNorm += weight * leftValue * leftValue;
    rightNorm += weight * rightValue * rightValue;
  }

  if (leftNorm === 0 || rightNorm === 0) {
    return 0;
  }

  return dotProduct / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}
