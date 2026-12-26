import { muxOpusPacketsToOgg } from "./ogg-opus-remux";

export const MIN_TRIM_DURATION_SEC = 0.3;
export const VOICE_EDIT_SAMPLE_RATE = 48000;
export const VOICE_EDIT_BITRATE = 32000;

export type VoiceFilterPresetId = "natural" | "clear" | "podcast" | "loud" | "warm" | "custom";
export type FilterLevel = "off" | "mild" | "strong";

export interface VoiceFilterSettings {
  preset: VoiceFilterPresetId;
  /** Clean pre-amp gain in dB (-6 to +12). */
  preAmpDb: number;
  /** Auto-level / peak normalizer + smooth dynamics leveling. */
  normalize: boolean;
  /** Vocal presence clarity + low-rumble cleanup. */
  clarity: FilterLevel;
  /** Warm low-mid body boost. */
  warmth: FilterLevel;
  /** Gentle high-frequency smoothing to soften harsh "s/sh" tones. */
  softenHighs: boolean;
  /** Smooth broadcast dynamics compression to even out loud/quiet parts. */
  leveler: boolean;
}

export const VOICE_FILTER_PRESETS: Record<Exclude<VoiceFilterPresetId, "custom">, VoiceFilterSettings> = {
  natural: {
    preset: "natural",
    preAmpDb: 0,
    normalize: false,
    clarity: "off",
    warmth: "off",
    softenHighs: false,
    leveler: false,
  },
  clear: {
    preset: "clear",
    preAmpDb: 2,
    normalize: true,
    clarity: "mild",
    warmth: "off",
    softenHighs: false,
    leveler: true,
  },
  podcast: {
    preset: "podcast",
    preAmpDb: 3,
    normalize: true,
    clarity: "mild",
    warmth: "strong",
    softenHighs: false,
    leveler: true,
  },
  loud: {
    preset: "loud",
    preAmpDb: 7,
    normalize: true,
    clarity: "strong",
    warmth: "mild",
    softenHighs: false,
    leveler: true,
  },
  warm: {
    preset: "warm",
    preAmpDb: 1,
    normalize: true,
    clarity: "off",
    warmth: "mild",
    softenHighs: true,
    leveler: true,
  },
};

export function hasActiveVoiceFilters(filters: VoiceFilterSettings): boolean {
  return (
    Math.abs(filters.preAmpDb) >= 0.25 ||
    filters.normalize ||
    filters.clarity !== "off" ||
    filters.warmth !== "off" ||
    filters.softenHighs ||
    filters.leveler
  );
}

export interface DecodedClipAudio {
  samples: Float32Array;
  sampleRate: number;
  duration: number;
}

/** Downmix an AudioBuffer to a single mono Float32Array. */
export function mixAudioBufferToMono(buffer: AudioBuffer): Float32Array {
  if (buffer.numberOfChannels <= 1) {
    return new Float32Array(buffer.getChannelData(0));
  }
  const length = buffer.length;
  const channels = buffer.numberOfChannels;
  const mono = new Float32Array(length);
  for (let ch = 0; ch < channels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      mono[i] += data[i] / channels;
    }
  }
  return mono;
}

/** Decode any browser-playable audio Blob into mono PCM samples. */
export async function decodeClipToMonoPcm(blob: Blob): Promise<DecodedClipAudio> {
  const AudioContextCtor = window.AudioContext;
  if (!AudioContextCtor) {
    throw new Error("Web Audio API is not supported in this browser");
  }
  const ctx = new AudioContextCtor();
  try {
    const arrayBuffer = await blob.arrayBuffer();
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer.slice(0));
    const samples = mixAudioBufferToMono(audioBuffer);
    return {
      samples,
      sampleRate: audioBuffer.sampleRate,
      duration: audioBuffer.duration,
    };
  } finally {
    if (ctx.state !== "closed") {
      void ctx.close();
    }
  }
}

export interface WaveformEnvelope {
  peaks: Float32Array;
  rms: Float32Array;
}

export interface AudioLoudnessStats {
  peakDb: number;
  rmsDb: number;
}

/**
 * Convert linear amplitude (0..1) into a perceptually scaled display height (0..1)
 * using a -54 dBFS..0 dBFS logarithmic curve so both quiet whispers and subtle
 * filter/pre-amp changes remain clearly visible without hiding real loudness differences.
 */
export function linearToPerceptualLevel(linear: number, floorDb = -54): number {
  if (!Number.isFinite(linear) || linear <= 0.00001) return 0;
  const db = 20 * Math.log10(Math.min(1, linear));
  if (db <= floorDb) return 0;
  return Math.max(0, Math.min(1, (db - floorDb) / -floorDb));
}

/**
 * Compute high-resolution absolute Peak & RMS envelopes (0..1 linear) over a slice
 * of mono PCM samples. Unlike auto-normalized bar peaks, these preserve true loudness
 * so Pre-Amp, Normalizer, Compressor, and EQ changes are immediately visible.
 */
export function computeWaveformEnvelope(
  samples: Float32Array,
  sampleRate: number,
  columnCount = 320,
  viewStartSec = 0,
  viewEndSec?: number
): WaveformEnvelope {
  const count = Math.max(1, Math.floor(columnCount));
  const peaks = new Float32Array(count);
  const rms = new Float32Array(count);
  if (samples.length === 0 || sampleRate <= 0) return { peaks, rms };

  const totalSec = samples.length / sampleRate;
  const startSec = Math.max(0, Math.min(viewStartSec, totalSec));
  const endSec = Math.max(startSec, Math.min(viewEndSec ?? totalSec, totalSec));
  const startIdx = Math.floor(startSec * sampleRate);
  const endIdx = Math.max(startIdx + 1, Math.min(samples.length, Math.ceil(endSec * sampleRate)));
  const span = endIdx - startIdx;
  const blockSize = span / count;

  for (let i = 0; i < count; i++) {
    const s = startIdx + Math.floor(i * blockSize);
    const e = Math.max(s + 1, Math.min(endIdx, startIdx + Math.floor((i + 1) * blockSize)));
    let maxAbs = 0;
    let energy = 0;
    for (let j = s; j < e; j++) {
      const abs = Math.abs(samples[j]);
      if (abs > maxAbs) maxAbs = abs;
      energy += abs * abs;
    }
    peaks[i] = Math.min(1, maxAbs);
    rms[i] = Math.min(1, Math.sqrt(energy / (e - s)));
  }

  return { peaks, rms };
}

/** Measure peak and active-speech RMS levels in dBFS for live studio metering. */
export function measureLoudnessStats(samples: Float32Array): AudioLoudnessStats {
  if (samples.length === 0) return { peakDb: -Infinity, rmsDb: -Infinity };
  let peak = 0;
  let energy = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > peak) peak = abs;
    energy += abs * abs;
  }
  const rms = Math.sqrt(energy / samples.length);
  const peakDb = peak > 0.00001 ? 20 * Math.log10(peak) : -Infinity;
  const rmsDb = rms > 0.00001 ? 20 * Math.log10(rms) : -Infinity;
  return { peakDb, rmsDb };
}

/** Compute normalized bar peaks (0..1) across mono PCM samples for waveform visualization. */
export function computeWaveformPeaks(samples: Float32Array, barCount = 96): number[] {
  const count = Math.max(1, Math.floor(barCount));
  if (samples.length === 0) return Array.from({ length: count }, () => 0);

  const rawPeaks = new Float32Array(count);
  const blockSize = samples.length / count;
  let maxPeak = 0;

  for (let i = 0; i < count; i++) {
    const start = Math.floor(i * blockSize);
    const end = Math.max(start + 1, Math.min(samples.length, Math.floor((i + 1) * blockSize)));
    let energy = 0;
    let peak = 0;
    for (let j = start; j < end; j++) {
      const abs = Math.abs(samples[j]);
      if (abs > peak) peak = abs;
      energy += abs * abs;
    }
    const rms = Math.sqrt(energy / (end - start));
    const level = rms * 0.65 + peak * 0.35;
    rawPeaks[i] = level;
    if (level > maxPeak) maxPeak = level;
  }

  const normalizer = maxPeak > 0.005 ? maxPeak : 1;
  return Array.from(rawPeaks, (v) => Math.max(0, Math.min(1, v / normalizer)));
}

/**
 * Detect non-silent speech bounds at the start and end of a recording,
 * preserving a short padding margin so word onsets and endings stay natural.
 */
export function detectTrimSilenceRange(
  samples: Float32Array,
  sampleRate: number,
  options?: { threshold?: number; padSec?: number }
): { startSec: number; endSec: number } {
  const duration = samples.length / sampleRate;
  if (samples.length === 0 || duration <= MIN_TRIM_DURATION_SEC) {
    return { startSec: 0, endSec: duration };
  }

  let globalPeak = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > globalPeak) globalPeak = abs;
  }
  const threshold = options?.threshold ?? Math.max(0.015, Math.min(0.06, globalPeak * 0.08));
  const padSec = options?.padSec ?? 0.14;
  const windowSize = Math.max(1, Math.floor(sampleRate * 0.02));

  let firstActiveSample = -1;
  let lastActiveSample = -1;

  for (let offset = 0; offset < samples.length; offset += windowSize) {
    const end = Math.min(samples.length, offset + windowSize);
    let peak = 0;
    for (let i = offset; i < end; i++) {
      const abs = Math.abs(samples[i]);
      if (abs > peak) peak = abs;
    }
    if (peak >= threshold) {
      if (firstActiveSample === -1) firstActiveSample = offset;
      lastActiveSample = end;
    }
  }

  if (firstActiveSample === -1 || lastActiveSample === -1) {
    return { startSec: 0, endSec: duration };
  }

  let startSec = Math.max(0, firstActiveSample / sampleRate - padSec);
  let endSec = Math.min(duration, lastActiveSample / sampleRate + padSec);
  if (endSec - startSec < MIN_TRIM_DURATION_SEC) {
    startSec = Math.max(0, Math.min(startSec, duration - MIN_TRIM_DURATION_SEC));
    endSec = Math.min(duration, startSec + MIN_TRIM_DURATION_SEC);
  }
  return { startSec, endSec };
}

/** Soft-knee ceiling limiter so strong pre-amp boosts stay smooth and never harshly clip. */
export function applySoftLimiter(samples: Float32Array, ceiling = 0.92): void {
  const kneeStart = 0.72;
  const headroom = Math.max(0.05, ceiling - kneeStart);
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    const abs = Math.abs(x);
    if (abs > kneeStart) {
      const excess = (abs - kneeStart) / headroom;
      const compressed = kneeStart + headroom * Math.tanh(excess);
      samples[i] = x < 0 ? -compressed : compressed;
    }
  }
}

/** Apply smooth raised-cosine fade-in & fade-out at both ends to prevent clicks. */
export function applyEdgeFades(samples: Float32Array, sampleRate: number, fadeMs = 8): void {
  const fadeSamples = Math.min(Math.floor((fadeMs / 1000) * sampleRate), Math.floor(samples.length / 4));
  for (let i = 0; i < fadeSamples; i++) {
    const ratio = 0.5 * (1 - Math.cos((Math.PI * i) / fadeSamples));
    samples[i] *= ratio;
    samples[samples.length - 1 - i] *= ratio;
  }
}

/**
 * Pure-TS mono PCM slice + pre-amp + peak normalize + soft limiter + edge fades.
 * Used directly for simple edits and as a deterministic fallback when OfflineAudioContext is unavailable.
 */
export function sliceAndProcessMonoPcm(
  samples: Float32Array,
  sampleRate: number,
  options: { startSec: number; endSec: number; normalize?: boolean; preAmpDb?: number; fadeMs?: number }
): Float32Array {
  const totalSec = samples.length / sampleRate;
  const safeStart = Math.max(0, Math.min(options.startSec, totalSec));
  const safeEnd = Math.max(safeStart, Math.min(options.endSec, totalSec));
  const startIdx = Math.floor(safeStart * sampleRate);
  const endIdx = Math.max(startIdx + 1, Math.min(samples.length, Math.ceil(safeEnd * sampleRate)));
  const sliced = new Float32Array(endIdx - startIdx);
  sliced.set(samples.subarray(startIdx, endIdx));

  const clampedPreAmpDb = Math.max(-6, Math.min(12, options.preAmpDb ?? 0));
  if (Math.abs(clampedPreAmpDb) >= 0.05) {
    const linearGain = Math.pow(10, clampedPreAmpDb / 20);
    for (let i = 0; i < sliced.length; i++) {
      sliced[i] *= linearGain;
    }
    applySoftLimiter(sliced, 0.94);
  }

  if (options.normalize && sliced.length > 0) {
    let peak = 0;
    for (let i = 0; i < sliced.length; i++) {
      const abs = Math.abs(sliced[i]);
      if (abs > peak) peak = abs;
    }
    // Target ~-1.2 dBFS (0.87) with safe +18 dB max boost so near-silence doesn't blow up
    if (peak > 0.002) {
      const gain = Math.min(8, 0.87 / peak);
      for (let i = 0; i < sliced.length; i++) {
        sliced[i] = Math.max(-1, Math.min(1, sliced[i] * gain));
      }
    }
  }

  applyEdgeFades(sliced, sampleRate, options.fadeMs ?? 8);
  return sliced;
}

/**
 * Full studio-quality offline audio mastering chain:
 * Slice -> Pre-Amp -> 85Hz Rumble Filter -> Warmth EQ -> Clarity Presence EQ -> High-Smooth -> Broadcast Leveler -> Peak Normalize + Soft Limiter -> Edge Fades.
 * Uses browser-native OfflineAudioContext for high-precision biquad EQ & dynamics compression,
 * with seamless pure-TS fallback when OfflineAudioContext is unavailable.
 */
export async function renderEditedVoicePcm(
  samples: Float32Array,
  sampleRate: number,
  options: { startSec: number; endSec: number; filters: VoiceFilterSettings; fadeMs?: number }
): Promise<Float32Array> {
  const { filters } = options;
  const needsWebAudioDsp =
    filters.clarity !== "off" || filters.warmth !== "off" || filters.softenHighs || filters.leveler;

  if (!needsWebAudioDsp || typeof window === "undefined" || typeof window.OfflineAudioContext !== "function") {
    return sliceAndProcessMonoPcm(samples, sampleRate, {
      startSec: options.startSec,
      endSec: options.endSec,
      preAmpDb: filters.preAmpDb,
      normalize: filters.normalize,
      fadeMs: options.fadeMs,
    });
  }

  const sliced = sliceAndProcessMonoPcm(samples, sampleRate, {
    startSec: options.startSec,
    endSec: options.endSec,
    preAmpDb: 0,
    normalize: false,
    fadeMs: 0,
  });

  try {
    const offline = new window.OfflineAudioContext(1, sliced.length, sampleRate);
    const sourceBuffer = offline.createBuffer(1, sliced.length, sampleRate);
    sourceBuffer.copyToChannel(new Float32Array(sliced), 0);

    const source = offline.createBufferSource();
    source.buffer = sourceBuffer;

    let head: AudioNode = source;

    // 1. Pre-amp input gain
    const clampedPreAmpDb = Math.max(-6, Math.min(12, filters.preAmpDb));
    if (Math.abs(clampedPreAmpDb) >= 0.05) {
      const preAmp = offline.createGain();
      preAmp.gain.value = Math.pow(10, clampedPreAmpDb / 20);
      head.connect(preAmp);
      head = preAmp;
    }

    // 2. Gentle 85 Hz high-pass rumble cleanup when tonal shaping is active
    const highpass = offline.createBiquadFilter();
    highpass.type = "highpass";
    highpass.frequency.value = 85;
    highpass.Q.value = 0.707;
    head.connect(highpass);
    head = highpass;

    // 3. Warmth low-mid body shelf
    if (filters.warmth !== "off") {
      const warmth = offline.createBiquadFilter();
      warmth.type = "peaking";
      warmth.frequency.value = 185;
      warmth.Q.value = 0.85;
      warmth.gain.value = filters.warmth === "strong" ? 4.5 : 2.2;
      head.connect(warmth);
      head = warmth;
    }

    // 4. Clarity vocal presence boost
    if (filters.clarity !== "off") {
      const clarity = offline.createBiquadFilter();
      clarity.type = "peaking";
      clarity.frequency.value = 3200;
      clarity.Q.value = 1.0;
      clarity.gain.value = filters.clarity === "strong" ? 4.8 : 2.5;
      head.connect(clarity);
      head = clarity;
    }

    // 5. High-frequency softening for cozy / less-sibilant voice
    if (filters.softenHighs) {
      const soft = offline.createBiquadFilter();
      soft.type = "highshelf";
      soft.frequency.value = 6500;
      soft.gain.value = -3.2;
      head.connect(soft);
      head = soft;
    }

    // 6. Smooth broadcast leveler / compressor
    if (filters.leveler) {
      const comp = offline.createDynamicsCompressor();
      comp.threshold.value = -20;
      comp.knee.value = 18;
      comp.ratio.value = 3.5;
      comp.attack.value = 0.006;
      comp.release.value = 0.16;
      head.connect(comp);
      head = comp;
    }

    head.connect(offline.destination);
    source.start(0);

    const rendered = await offline.startRendering();
    const output = new Float32Array(rendered.getChannelData(0));

    // 7. Soft ceiling + optional peak normalization + click-free edge fades
    applySoftLimiter(output, 0.94);

    if (filters.normalize && output.length > 0) {
      let peak = 0;
      for (let i = 0; i < output.length; i++) {
        const abs = Math.abs(output[i]);
        if (abs > peak) peak = abs;
      }
      if (peak > 0.002) {
        const gain = Math.min(8, 0.87 / peak);
        for (let i = 0; i < output.length; i++) {
          output[i] = Math.max(-1, Math.min(1, output[i] * gain));
        }
      }
    }

    applyEdgeFades(output, sampleRate, options.fadeMs ?? 8);
    return output;
  } catch {
    return sliceAndProcessMonoPcm(samples, sampleRate, {
      startSec: options.startSec,
      endSec: options.endSec,
      preAmpDb: filters.preAmpDb,
      normalize: filters.normalize,
      fadeMs: options.fadeMs,
    });
  }
}

/** Linear mono resampler for matching Opus's 48 kHz input rate when needed. */
export function resampleMonoLinear(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || samples.length === 0) return samples;
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = samples[Math.min(idx, samples.length - 1)];
    const s1 = samples[Math.min(idx + 1, samples.length - 1)];
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

/** Encode mono Float32 PCM into a standard 16-bit PCM WAV Blob (universal fallback). */
export function encodeWavMono(samples: Float32Array, sampleRate: number): Blob {
  const dataSize = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

interface WebCodecsAudioEncoderLike {
  configure: (config: {
    codec: string;
    sampleRate: number;
    numberOfChannels: number;
    bitrate: number;
  }) => void;
  encode: (data: unknown) => void;
  flush: () => Promise<void>;
  close: () => void;
}

interface WebCodecsAudioEncoderCtor {
  new (init: {
    output: (chunk: { byteLength: number; copyTo: (dest: Uint8Array) => void }) => void;
    error: (err: unknown) => void;
  }): WebCodecsAudioEncoderLike;
  isConfigSupported?: (config: {
    codec: string;
    sampleRate: number;
    numberOfChannels: number;
    bitrate: number;
  }) => Promise<{ supported?: boolean }>;
}

/**
 * Encode edited mono PCM samples into a compact 32 kbps mono Ogg Opus (.ogg) Voice Note
 * using native WebCodecs AudioEncoder when available, falling back to 16-bit WAV otherwise.
 */
export async function encodePcmToVoiceBlob(samples: Float32Array, sampleRate: number): Promise<Blob> {
  const g = globalThis as unknown as {
    AudioEncoder?: WebCodecsAudioEncoderCtor;
    AudioData?: new (init: {
      format: "f32";
      sampleRate: number;
      numberOfFrames: number;
      numberOfChannels: number;
      timestamp: number;
      data: Float32Array;
    }) => { close: () => void };
  };

  if (typeof g.AudioEncoder === "function" && typeof g.AudioData === "function") {
    try {
      const config = {
        codec: "opus",
        sampleRate: VOICE_EDIT_SAMPLE_RATE,
        numberOfChannels: 1,
        bitrate: VOICE_EDIT_BITRATE,
      };
      if (typeof g.AudioEncoder.isConfigSupported === "function") {
        const support = await g.AudioEncoder.isConfigSupported(config);
        if (!support?.supported) {
          return encodeWavMono(samples, sampleRate);
        }
      }

      const pcm48k = resampleMonoLinear(samples, sampleRate, VOICE_EDIT_SAMPLE_RATE);
      const packets: Uint8Array[] = [];
      let encodeError: unknown = null;

      const encoder = new g.AudioEncoder({
        output: (chunk) => {
          const pkt = new Uint8Array(chunk.byteLength);
          chunk.copyTo(pkt);
          if (pkt.length > 0) packets.push(pkt);
        },
        error: (err) => {
          encodeError = err;
        },
      });

      encoder.configure(config);

      const CHUNK_FRAMES = 9600;
      for (let offset = 0; offset < pcm48k.length; offset += CHUNK_FRAMES) {
        const slice = pcm48k.subarray(offset, Math.min(pcm48k.length, offset + CHUNK_FRAMES));
        const audioData = new g.AudioData({
          format: "f32",
          sampleRate: VOICE_EDIT_SAMPLE_RATE,
          numberOfFrames: slice.length,
          numberOfChannels: 1,
          timestamp: Math.round((offset / VOICE_EDIT_SAMPLE_RATE) * 1_000_000),
          data: slice,
        });
        encoder.encode(audioData);
        audioData.close();
      }

      await encoder.flush();
      encoder.close();

      if (!encodeError && packets.length > 0) {
        const serial = (Math.floor(Math.random() * 0x7fffffff) + 1) >>> 0;
        const oggBytes = muxOpusPacketsToOgg(packets, {
          channels: 1,
          preSkip: 312,
          inputSampleRate: VOICE_EDIT_SAMPLE_RATE,
          serialNumber: serial,
        });
        if (oggBytes) {
          const buffer = oggBytes.buffer.slice(oggBytes.byteOffset, oggBytes.byteOffset + oggBytes.byteLength) as ArrayBuffer;
          return new Blob([buffer], { type: "audio/ogg; codecs=opus" });
        }
      }
    } catch {
      // Fall through cleanly to universal WAV fallback
    }
  }

  return encodeWavMono(samples, sampleRate);
}
