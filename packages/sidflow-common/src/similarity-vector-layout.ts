export const PERCEPTUAL_VECTOR_NAMES = [
  "tempoFused",
  "onsetDensityFused",
  "rhythmicRegularityFused",
  "syncopationSid",
  "arpeggioRateSid",
  "waveTriangleRatio",
  "waveSawRatio",
  "wavePulseRatio",
  "waveNoiseRatio",
  "pwmActivitySid",
  "filterCutoffMeanSid",
  "filterMotionFused",
  "sidSamplePlaybackActivity",
  "melodicClarityFused",
  "bassPresenceFused",
  "accompanimentShareSid",
  "voiceRoleEntropySid",
  "adsrPluckRatioSid",
  "adsrPadRatioSid",
  "loudnessFused",
  "dynamicRangeWav",
  "inharmonicityWav",
  "mfccResidual1",
  "mfccResidual2",
] as const;

export const SIMILARITY_TONAL_DIMENSIONS = [
  "sidPolyphonyMean",
  "sidNoteDurationMean",
  "sidNoteRate",
  "sidTonalPresent",
  "sidPitchClassEntropy",
  "sidMelodicMeanAbsInterval",
  "sidMelodicRange",
  "sidNoteDurationEntropy",
  "sidTonicWeight",
  "sidMelodicLeapRatio",
  "sidKeyStrength",
] as const;

export const SIMILARITY_PLAYROUTINE_DIMENSIONS = [
  "sidWriteSpreadEntropy",
  "sidWritesPerFrame",
  "sidWriteShareControl",
  "sidWriteRateRegularity",
  "sidWriteShareFilter",
  "sidWriteSharePulseWidth",
  "sidWriteShareEnvelope",
  "sidWriteShareVolume",
  "sidWriteShareFrequency",
  "sidSilentFrameRatio",
  "sidVoiceCount3Ratio",
  "sidVoiceCountVariation",
  "sidVoiceCount1Ratio",
  "sidVoiceCount2Ratio",
  "sidMultiSpeedRatio",
] as const;

export const SIMILARITY_DRIVER_SHAPE_DIMENSIONS = [
  "sidWriteFramePositionMean",
  "sidWriteFramePositionSpread",
  "sidWriteRedundantRatio",
  "sidWriteRegisterCoverage",
  "sidWriteOrderEntropy",
  "sidWriteVoice1Share",
  "sidWriteVoice2Share",
  "sidWriteVoice3Share",
] as const;

export const SIMILARITY_APPENDED_DIMENSIONS = [
  ...SIMILARITY_TONAL_DIMENSIONS,
  ...SIMILARITY_PLAYROUTINE_DIMENSIONS,
  ...SIMILARITY_DRIVER_SHAPE_DIMENSIONS,
] as const;

export const CLASSIFICATION_VECTOR_NAMES = [
  ...PERCEPTUAL_VECTOR_NAMES,
  ...SIMILARITY_APPENDED_DIMENSIONS,
] as const;

type ClassificationDimension = (typeof CLASSIFICATION_VECTOR_NAMES)[number];

const PLAY_ROUTINE_FEATURES: ReadonlySet<ClassificationDimension> = new Set([
  "sidSamplePlaybackActivity",
  "sidWriteSpreadEntropy",
  "sidWritesPerFrame",
  "sidWriteShareControl",
  "sidWriteRateRegularity",
  "sidWriteShareFilter",
  "sidWriteSharePulseWidth",
  "sidWriteShareEnvelope",
  "sidWriteShareVolume",
  "sidWriteShareFrequency",
  "sidSilentFrameRatio",
  "sidMultiSpeedRatio",
  "sidWriteFramePositionMean",
  "sidWriteFramePositionSpread",
  "sidWriteRedundantRatio",
  "sidWriteRegisterCoverage",
  "sidWriteOrderEntropy",
  "sidWriteVoice1Share",
  "sidWriteVoice2Share",
  "sidWriteVoice3Share",
]);

const publishedIndices = CLASSIFICATION_VECTOR_NAMES.flatMap((name, index) =>
  PLAY_ROUTINE_FEATURES.has(name) ? [] : [index],
);

export const PUBLISHED_SIMILARITY_VECTOR_NAMES = publishedIndices.map((index) =>
  CLASSIFICATION_VECTOR_NAMES[index]!,
);

export function projectPublishedSimilarityVector<T>(vector: readonly T[]): T[] {
  return publishedIndices.map((index) => vector[index]!);
}
