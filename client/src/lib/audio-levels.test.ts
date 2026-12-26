import { describe, expect, it } from "vitest";
import { appendLevelSample, calculateRms, HISTOGRAM_SAMPLE_COUNT } from "./audio-levels";

describe("calculateRms", () => {
  it("returns zero for silence centered at the Web Audio midpoint", () => {
    expect(calculateRms(new Uint8Array([128, 128, 128]))).toBe(0);
  });

  it("computes RMS across the time-domain samples", () => {
    expect(calculateRms(new Uint8Array([128, 160, 96, 128]))).toBeCloseTo(Math.sqrt(1 / 32));
  });

  it("handles an empty sample buffer", () => {
    expect(calculateRms(new Uint8Array())).toBe(0);
  });
});

describe("appendLevelSample", () => {
  it("keeps samples in chronological order and drops the oldest beyond capacity", () => {
    expect(appendLevelSample([0.2, 0.4], 0.6, 2)).toEqual([0.4, 0.6]);
  });

  it("clamps samples and uses the standard recent-history capacity", () => {
    const history = appendLevelSample(Array.from({ length: HISTOGRAM_SAMPLE_COUNT }, (_, i) => i / HISTOGRAM_SAMPLE_COUNT), 4);
    expect(history).toHaveLength(HISTOGRAM_SAMPLE_COUNT);
    expect(history[0]).toBeCloseTo(1 / HISTOGRAM_SAMPLE_COUNT);
    expect(history.at(-1)).toBe(1);
  });

  it("returns no samples when the requested capacity is zero", () => {
    expect(appendLevelSample([0.5], 0.7, 0)).toEqual([]);
  });
});
