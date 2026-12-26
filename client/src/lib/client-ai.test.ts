import { describe, expect, it } from "vitest";
import {
  applySpeechSegmentsMask,
  buildSpeechSegmentsFromProbs,
  clearUserVoiceprint,
  cosineSimilarity,
  detectEnergySpeechSegments,
  extractKaldiFbank80,
  l2Normalize,
  loadUserVoiceprint,
  saveUserVoiceprint,
} from "./client-ai";

describe("extractKaldiFbank80", () => {
  it("extracts 80-dim CMVN-normalized log-Mel frames for 16 kHz audio", () => {
    const samples = new Float32Array(16000); // 1 second
    for (let i = 0; i < samples.length; i++) {
      samples[i] = Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.4;
    }
    const { data, frames } = extractKaldiFbank80(samples);
    expect(frames).toBe(98); // floor((16000 - 400) / 160) + 1
    expect(data.length).toBe(frames * 80);

    // Every feature bin should have ~0 mean after per-utterance CMVN
    let bin0Sum = 0;
    for (let t = 0; t < frames; t++) bin0Sum += data[t * 80];
    expect(Math.abs(bin0Sum / frames)).toBeLessThan(1e-4);
  });
});

describe("cosineSimilarity and voiceprint persistence", () => {
  it("computes normalized cosine similarity accurately", () => {
    const a = l2Normalize(new Float32Array([3, 4, 0]));
    const b = l2Normalize(new Float32Array([6, 8, 0]));
    const c = l2Normalize(new Float32Array([-4, 3, 0]));
    expect(cosineSimilarity(a, b)).toBeCloseTo(1, 5);
    expect(cosineSimilarity(a, c)).toBeCloseTo(0, 5);
  });

  it("persists and clears a local voiceprint safely", () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => { data.set(k, v); },
      removeItem: (k: string) => { data.delete(k); },
    };

    expect(loadUserVoiceprint(storage)).toBeNull();
    const fakeEmb = Array.from({ length: 192 }, (_, i) => i / 192);
    saveUserVoiceprint({ embedding: fakeEmb, createdAt: 12345, durationSec: 4.5 }, storage);
    expect(loadUserVoiceprint(storage)).toEqual({
      embedding: fakeEmb,
      createdAt: 12345,
      durationSec: 4.5,
    });
    clearUserVoiceprint(storage);
    expect(loadUserVoiceprint(storage)).toBeNull();
  });
});

describe("speech segmentation and click-free masking", () => {
  it("merges close speech bursts, filters tiny blips, and attenuates non-speech smoothly", () => {
    // 100 frames of 50ms = 5s; speech at 1.0..2.0s and 2.15..3.0s (gap 0.15s <= mergeGap 0.28s)
    const probs = new Float32Array(100);
    for (let i = 20; i < 40; i++) probs[i] = 0.9;
    for (let i = 43; i < 60; i++) probs[i] = 0.85;
    probs[5] = 0.95; // single 50ms blip -> ignored

    const segments = buildSpeechSegmentsFromProbs(probs, 0.05, 5.0);
    expect(segments).toHaveLength(1);
    expect(segments[0].startSec).toBeCloseTo(0.86, 2);
    expect(segments[0].endSec).toBeCloseTo(3.22, 2);

    const samples = new Float32Array(5000).fill(0.5);
    const masked = applySpeechSegmentsMask(samples, 1000, segments, { floorGain: 0.01, rampMs: 10 });
    expect(masked[100]).toBeCloseTo(0.005, 4); // muted before speech
    expect(masked[1500]).toBeCloseTo(0.5, 4); // full volume inside speech
    expect(masked[4500]).toBeCloseTo(0.005, 4); // muted after speech
  });

  it("detects energy-based speech segments as fallback when Silero VAD is not cached", () => {
    const samples = new Float32Array(4000);
    for (let i = 1000; i < 2500; i++) samples[i] = Math.sin(i * 0.2) * 0.4;
    const segments = detectEnergySpeechSegments(samples, 1000);
    expect(segments).toHaveLength(1);
    expect(segments[0].startSec).toBeLessThan(1.0);
    expect(segments[0].endSec).toBeGreaterThan(2.5);
  });
});
