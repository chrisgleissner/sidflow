import { CLASSIFICATION_VECTOR_NAMES, SIMILARITY_APPENDED_DIMENSIONS } from "@sidflow/common";
import { buildPerceptualVector, type DeterministicRatingModel } from "./deterministic-ratings.js";
import type { FeatureVector } from "./index.js";

export {
  SIMILARITY_APPENDED_DIMENSIONS,
  SIMILARITY_DRIVER_SHAPE_DIMENSIONS,
  SIMILARITY_PLAYROUTINE_DIMENSIONS,
  SIMILARITY_TONAL_DIMENSIONS,
} from "@sidflow/common";

export const SIMILARITY_VECTOR_DIMENSIONS = CLASSIFICATION_VECTOR_NAMES.length;

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

/** Return whether the track has pitched notes in the analysis window. */
function appendedDimensionValue(features: FeatureVector, name: string): number {
  if (name === "sidTonalPresent") {
    return features.sidTonalVariant === "tonal" ? 1 : 0;
  }
  const value = features[name];
  return typeof value === "number" ? clamp01(value) : 0;
}

export function buildSimilarityVector(
  model: DeterministicRatingModel,
  features: FeatureVector,
): number[] {
  const perceptual = buildPerceptualVector(model, features);
  const appended = SIMILARITY_APPENDED_DIMENSIONS.map((name) => appendedDimensionValue(features, name));
  return [...perceptual, ...appended];
}
