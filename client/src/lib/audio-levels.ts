export const HISTOGRAM_SAMPLE_COUNT = 72;
export const HISTOGRAM_SAMPLE_INTERVAL_MS = 150;

/** Root-mean-square amplitude for unsigned 8-bit Web Audio time-domain samples. */
export function calculateRms(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  let energy = 0;
  for (let i = 0; i < samples.length; i++) {
    const amplitude = (samples[i] - 128) / 128;
    energy += amplitude * amplitude;
  }
  return Math.sqrt(energy / samples.length);
}

/** Add a normalized sample while retaining only the newest `maxSamples` buckets. */
export function appendLevelSample(history: readonly number[], level: number, maxSamples = HISTOGRAM_SAMPLE_COUNT): number[] {
  const limit = Math.max(0, Math.floor(maxSamples));
  if (limit === 0) return [];
  const normalized = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
  return [...history, normalized].slice(-limit);
}
