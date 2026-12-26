import { describe, expect, it } from "vitest";
import {
  applySoftLimiter,
  computeWaveformEnvelope,
  computeWaveformPeaks,
  detectTrimSilenceRange,
  encodeWavMono,
  hasActiveVoiceFilters,
  linearToPerceptualLevel,
  measureLoudnessStats,
  renderEditedVoicePcm,
  resampleMonoLinear,
  sliceAndProcessMonoPcm,
  VOICE_FILTER_PRESETS,
} from "./audio-editor";

describe("computeWaveformPeaks", () => {
  it("normalizes waveform bars to 0..1 with louder regions higher than quiet regions", () => {
    const samples = new Float32Array(400);
    for (let i = 200; i < 400; i++) samples[i] = 0.5;
    const peaks = computeWaveformPeaks(samples, 4);
    expect(peaks).toHaveLength(4);
    expect(peaks[0]).toBe(0);
    expect(peaks[1]).toBe(0);
    expect(peaks[2]).toBeCloseTo(1);
    expect(peaks[3]).toBeCloseTo(1);
  });
});

describe("detectTrimSilenceRange", () => {
  it("trims leading and trailing silence while preserving natural speech padding", () => {
    const sampleRate = 1000;
    const samples = new Float32Array(5000); // 5 seconds
    // Speech between 1.5s and 3.5s
    for (let i = 1500; i < 3500; i++) {
      samples[i] = Math.sin(i * 0.2) * 0.6;
    }
    const range = detectTrimSilenceRange(samples, sampleRate, { padSec: 0.15 });
    expect(range.startSec).toBeGreaterThan(1.2);
    expect(range.startSec).toBeLessThanOrEqual(1.4);
    expect(range.endSec).toBeGreaterThanOrEqual(3.6);
    expect(range.endSec).toBeLessThan(3.8);
  });
});

describe("sliceAndProcessMonoPcm", () => {
  it("slices the requested range, normalizes quiet peaks, and applies click-free edge fades", () => {
    const sampleRate = 1000;
    const samples = new Float32Array(2000).fill(0.1);
    const result = sliceAndProcessMonoPcm(samples, sampleRate, {
      startSec: 0.5,
      endSec: 1.5,
      normalize: true,
      fadeMs: 10,
    });
    expect(result.length).toBe(1000);
    // Edge fades start and end at 0
    expect(result[0]).toBeCloseTo(0);
    expect(result[result.length - 1]).toBeCloseTo(0);
    // Middle peak normalized to 0.84 (0.1 * 8 = 0.8 clamped by max 8x gain)
    expect(result[500]).toBeCloseTo(0.8);
  });
});

describe("resampleMonoLinear", () => {
  it("resamples sample count proportionally", () => {
    const input = new Float32Array(44100).fill(0.25);
    const out = resampleMonoLinear(input, 44100, 48000);
    expect(out.length).toBe(48000);
    expect(out[1000]).toBeCloseTo(0.25);
  });
});

describe("encodeWavMono", () => {
  it("produces a valid RIFF WAVE 16-bit mono PCM blob", async () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1]);
    const wav = encodeWavMono(samples, 48000);
    expect(wav.type).toBe("audio/wav");
    const bytes = new Uint8Array(await wav.arrayBuffer());
    expect(bytes.length).toBe(44 + samples.length * 2);
    expect(String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])).toBe("RIFF");
    expect(String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11])).toBe("WAVE");
    const view = new DataView(bytes.buffer);
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(48000);
    expect(view.getUint16(34, true)).toBe(16);
  });
});

describe("voice filter presets, pre-amp, and soft limiter", () => {
  it("reports natural preset as inactive and studio presets as active", () => {
    expect(hasActiveVoiceFilters(VOICE_FILTER_PRESETS.natural)).toBe(false);
    expect(hasActiveVoiceFilters(VOICE_FILTER_PRESETS.clear)).toBe(true);
    expect(hasActiveVoiceFilters(VOICE_FILTER_PRESETS.podcast)).toBe(true);
    expect(hasActiveVoiceFilters(VOICE_FILTER_PRESETS.loud)).toBe(true);
    expect(hasActiveVoiceFilters(VOICE_FILTER_PRESETS.warm)).toBe(true);
  });

  it("applies pre-amp gain and keeps hot signals cleanly below ceiling via soft limiter", async () => {
    const hot = new Float32Array([0.5, 1.8, -2.5]);
    applySoftLimiter(hot, 0.92);
    expect(hot[0]).toBeCloseTo(0.5);
    expect(hot[1]).toBeLessThanOrEqual(0.921);
    expect(hot[2]).toBeGreaterThanOrEqual(-0.921);

    const quiet = new Float32Array(2000).fill(0.15);
    const boosted = await renderEditedVoicePcm(quiet, 1000, {
      startSec: 0,
      endSec: 2,
      filters: { ...VOICE_FILTER_PRESETS.natural, preAmpDb: 6 },
    });
    expect(boosted[1000]).toBeGreaterThan(0.28);
    expect(boosted[1000]).toBeLessThan(0.32);
  });

  it("preserves true loudness differences in perceptual waveform envelopes and dBFS stats", () => {
    const quiet = new Float32Array(2000).fill(0.05);
    const loud = new Float32Array(2000).fill(0.5);

    const quietEnv = computeWaveformEnvelope(quiet, 1000, 10, 0, 2);
    const loudEnv = computeWaveformEnvelope(loud, 1000, 10, 0, 2);
    expect(linearToPerceptualLevel(quietEnv.peaks[5])).toBeGreaterThan(0.4);
    expect(linearToPerceptualLevel(loudEnv.peaks[5])).toBeGreaterThan(linearToPerceptualLevel(quietEnv.peaks[5]));

    const quietStats = measureLoudnessStats(quiet);
    const loudStats = measureLoudnessStats(loud);
    expect(loudStats.peakDb - quietStats.peakDb).toBeCloseTo(20, 1);
  });
});
