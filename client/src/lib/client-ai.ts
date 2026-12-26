import { resampleMonoLinear } from "./audio-editor";
import {
  getDeepFilterCoreJsUrl,
  getOrtWasmBasePath,
  loadCachedModel,
} from "./model-store";

export const AI_SAMPLE_RATE = 16000;
const VOICEPRINT_STORAGE_KEY = "voicenote:voiceprint:v1";

export interface SpeechSegment {
  startSec: number;
  endSec: number;
  confidence: number;
}

export interface StoredVoiceprint {
  embedding: number[];
  createdAt: number;
  durationSec: number;
}

export interface VoiceprintFilterResult {
  samples: Float32Array;
  keptSegments: number;
  mutedSegments: number;
  totalSegments: number;
}

/** L2-normalize a vector in place and return it. */
export function l2Normalize(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  if (norm > 1e-8) {
    for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  }
  return vec;
}

/** Cosine similarity (-1..1) between two equal-length embedding vectors. */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 1e-8 ? dot / denom : 0;
}

/** Load the user's locally enrolled voiceprint (192-dim vector), if saved. */
export function loadUserVoiceprint(storage?: Pick<Storage, "getItem"> | null): StoredVoiceprint | null {
  try {
    const store = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    const raw = store?.getItem(VOICEPRINT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredVoiceprint>;
    if (!Array.isArray(parsed.embedding) || parsed.embedding.length < 32) return null;
    return {
      embedding: parsed.embedding.map(Number),
      createdAt: Number(parsed.createdAt) || Date.now(),
      durationSec: Number(parsed.durationSec) || 0,
    };
  } catch {
    return null;
  }
}

/** Save the user's enrolled voiceprint locally (never uploaded anywhere). */
export function saveUserVoiceprint(
  voiceprint: StoredVoiceprint,
  storage?: Pick<Storage, "setItem"> | null
): void {
  try {
    const store = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    store?.setItem(VOICEPRINT_STORAGE_KEY, JSON.stringify(voiceprint));
  } catch {
    // Ignore storage errors
  }
}

/** Clear the saved voiceprint from local storage. */
export function clearUserVoiceprint(storage?: Pick<Storage, "removeItem"> | null): void {
  try {
    const store = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    store?.removeItem(VOICEPRINT_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

// ============================================================================
// Pure-TypeScript Kaldi 80-dim Log-Mel Filterbank Extractor (16 kHz)
// ============================================================================

function hzToMel(hz: number): number {
  return 1127 * Math.log(1 + hz / 700);
}

function melToHz(mel: number): number {
  return 700 * (Math.exp(mel / 1127) - 1);
}

const FFT_SIZE = 512;
const FRAME_LEN = 400; // 25 ms at 16 kHz
const FRAME_SHIFT = 160; // 10 ms at 16 kHz
const NUM_MEL_BINS = 80;

// Precompute Povey window (0.5 - 0.5*cos)^0.85
const POVEY_WINDOW = new Float32Array(FRAME_LEN);
for (let i = 0; i < FRAME_LEN; i++) {
  const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME_LEN - 1));
  POVEY_WINDOW[i] = Math.pow(Math.max(0, hann), 0.85);
}

// Precompute 80 triangular Mel filterbanks for 512-pt FFT at 16 kHz (20 Hz..7600 Hz)
const MEL_FILTERBANKS: Array<{ startBin: number; weights: Float32Array }> = (() => {
  const numBins = FFT_SIZE / 2 + 1;
  const lowMel = hzToMel(20);
  const highMel = hzToMel(7600);
  const melPoints = new Float32Array(NUM_MEL_BINS + 2);
  for (let i = 0; i < melPoints.length; i++) {
    melPoints[i] = lowMel + ((highMel - lowMel) * i) / (NUM_MEL_BINS + 1);
  }
  const binFreqStep = AI_SAMPLE_RATE / FFT_SIZE;

  const banks: Array<{ startBin: number; weights: Float32Array }> = [];
  for (let m = 0; m < NUM_MEL_BINS; m++) {
    const fLeft = melToHz(melPoints[m]);
    const fCenter = melToHz(melPoints[m + 1]);
    const fRight = melToHz(melPoints[m + 2]);
    const weights: number[] = [];
    let startBin = -1;
    for (let k = 0; k < numBins; k++) {
      const f = k * binFreqStep;
      let w = 0;
      if (f >= fLeft && f <= fCenter && fCenter > fLeft) {
        w = (f - fLeft) / (fCenter - fLeft);
      } else if (f > fCenter && f <= fRight && fRight > fCenter) {
        w = (fRight - f) / (fRight - fCenter);
      }
      if (w > 0) {
        if (startBin === -1) startBin = k;
        weights.push(w);
      } else if (startBin !== -1) {
        break;
      }
    }
    banks.push({ startBin: Math.max(0, startBin), weights: new Float32Array(weights) });
  }
  return banks;
})();

/** Iterative in-place radix-2 Cooley-Tukey FFT (length must be power of 2). */
function fftRadix2(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wLenRe = Math.cos(angle);
    const wLenIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }
}

/**
 * Compute Kaldi-compatible 80-dim log-Mel filterbank features with per-utterance CMVN
 * from 16 kHz mono PCM samples. Output shape: [1, frames, 80].
 */
export function extractKaldiFbank80(samples16k: Float32Array): { data: Float32Array; frames: number } {
  if (samples16k.length < FRAME_LEN) {
    const padded = new Float32Array(FRAME_LEN);
    padded.set(samples16k);
    samples16k = padded;
  }

  const frames = Math.max(1, Math.floor((samples16k.length - FRAME_LEN) / FRAME_SHIFT) + 1);
  const data = new Float32Array(frames * NUM_MEL_BINS);
  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  const power = new Float32Array(FFT_SIZE / 2 + 1);
  const binMeans = new Float64Array(NUM_MEL_BINS);

  for (let t = 0; t < frames; t++) {
    const offset = t * FRAME_SHIFT;
    // Remove per-frame DC offset
    let mean = 0;
    for (let i = 0; i < FRAME_LEN; i++) mean += samples16k[offset + i];
    mean /= FRAME_LEN;

    re.fill(0);
    im.fill(0);
    let prev = samples16k[offset] - mean;
    for (let i = 0; i < FRAME_LEN; i++) {
      const cur = samples16k[offset + i] - mean;
      const preEmph = i === 0 ? cur * 0.03 : cur - 0.97 * prev;
      prev = cur;
      re[i] = preEmph * POVEY_WINDOW[i];
    }

    fftRadix2(re, im);

    for (let k = 0; k <= FFT_SIZE / 2; k++) {
      power[k] = re[k] * re[k] + im[k] * im[k];
    }

    const rowOffset = t * NUM_MEL_BINS;
    for (let m = 0; m < NUM_MEL_BINS; m++) {
      const bank = MEL_FILTERBANKS[m];
      let energy = 0;
      for (let j = 0; j < bank.weights.length; j++) {
        energy += power[bank.startBin + j] * bank.weights[j];
      }
      const logE = Math.log(Math.max(energy, 1e-10));
      data[rowOffset + m] = logE;
      binMeans[m] += logE;
    }
  }

  // Per-utterance cepstral mean normalization (CMVN) — required by CAM++ / WeSpeaker
  for (let m = 0; m < NUM_MEL_BINS; m++) binMeans[m] /= frames;
  for (let t = 0; t < frames; t++) {
    const rowOffset = t * NUM_MEL_BINS;
    for (let m = 0; m < NUM_MEL_BINS; m++) {
      data[rowOffset + m] -= binMeans[m];
    }
  }

  return { data, frames };
}

// ============================================================================
// Pure DSP Speech Segment Merging & Click-Free Masking
// ============================================================================

/** Convert per-frame speech probabilities into padded, merged speech segments. */
export function buildSpeechSegmentsFromProbs(
  probs: ArrayLike<number>,
  frameDurationSec: number,
  totalDurationSec: number,
  options?: {
    threshold?: number;
    minSpeechSec?: number;
    mergeGapSec?: number;
    padStartSec?: number;
    padEndSec?: number;
  }
): SpeechSegment[] {
  const threshold = options?.threshold ?? 0.45;
  const minSpeechSec = options?.minSpeechSec ?? 0.16;
  const mergeGapSec = options?.mergeGapSec ?? 0.28;
  const padStartSec = options?.padStartSec ?? 0.14;
  const padEndSec = options?.padEndSec ?? 0.22;

  const raw: SpeechSegment[] = [];
  let inSpeech = false;
  let segStart = 0;
  let probSum = 0;
  let probCount = 0;

  for (let i = 0; i < probs.length; i++) {
    const p = probs[i];
    if (p >= threshold) {
      if (!inSpeech) {
        inSpeech = true;
        segStart = i * frameDurationSec;
        probSum = 0;
        probCount = 0;
      }
      probSum += p;
      probCount++;
    } else if (inSpeech) {
      const segEnd = i * frameDurationSec;
      raw.push({ startSec: segStart, endSec: segEnd, confidence: probCount > 0 ? probSum / probCount : 0 });
      inSpeech = false;
    }
  }
  if (inSpeech) {
    raw.push({
      startSec: segStart,
      endSec: Math.min(totalDurationSec, probs.length * frameDurationSec),
      confidence: probCount > 0 ? probSum / probCount : 0,
    });
  }

  // Filter tiny blips & apply padding
  const padded = raw
    .filter((s) => s.endSec - s.startSec >= minSpeechSec)
    .map((s) => ({
      startSec: Math.max(0, s.startSec - padStartSec),
      endSec: Math.min(totalDurationSec, s.endSec + padEndSec),
      confidence: s.confidence,
    }));

  // Merge segments separated by short natural pauses
  const merged: SpeechSegment[] = [];
  for (const seg of padded) {
    const prev = merged[merged.length - 1];
    if (prev && seg.startSec - prev.endSec <= mergeGapSec) {
      prev.endSec = Math.max(prev.endSec, seg.endSec);
      prev.confidence = Math.max(prev.confidence, seg.confidence);
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

/** Smoothly attenuate everything outside the kept speech segments with click-free cosine ramps. */
export function applySpeechSegmentsMask(
  samples: Float32Array,
  sampleRate: number,
  segments: readonly SpeechSegment[],
  options?: { floorGain?: number; rampMs?: number }
): Float32Array {
  const floorGain = options?.floorGain ?? 0.015;
  const rampSamples = Math.max(1, Math.floor(((options?.rampMs ?? 18) / 1000) * sampleRate));
  const gainMask = new Float32Array(samples.length).fill(floorGain);

  for (const seg of segments) {
    const s = Math.max(0, Math.floor(seg.startSec * sampleRate));
    const e = Math.min(samples.length, Math.ceil(seg.endSec * sampleRate));
    if (e <= s) continue;

    for (let i = s; i < e; i++) gainMask[i] = 1;

    // Fade-in ramp before/at start
    const fadeInStart = Math.max(0, s - rampSamples);
    const fadeInLen = s - fadeInStart;
    for (let i = 0; i < fadeInLen; i++) {
      const t = 0.5 * (1 - Math.cos((Math.PI * i) / fadeInLen));
      const g = floorGain + (1 - floorGain) * t;
      if (g > gainMask[fadeInStart + i]) gainMask[fadeInStart + i] = g;
    }

    // Fade-out ramp after end
    const fadeOutEnd = Math.min(samples.length, e + rampSamples);
    const fadeOutLen = fadeOutEnd - e;
    for (let i = 0; i < fadeOutLen; i++) {
      const t = 0.5 * (1 + Math.cos((Math.PI * i) / fadeOutLen));
      const g = floorGain + (1 - floorGain) * t;
      if (g > gainMask[e + i]) gainMask[e + i] = g;
    }
  }

  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    out[i] = samples[i] * gainMask[i];
  }
  return out;
}

/** Energy-based fallback segmenter when Silero VAD isn't cached yet. */
export function detectEnergySpeechSegments(samples: Float32Array, sampleRate: number): SpeechSegment[] {
  const windowSec = 0.04;
  const winLen = Math.max(1, Math.floor(sampleRate * windowSec));
  const count = Math.ceil(samples.length / winLen);
  const probs = new Float32Array(count);

  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  const threshold = Math.max(0.015, peak * 0.08);

  for (let w = 0; w < count; w++) {
    const s = w * winLen;
    const e = Math.min(samples.length, s + winLen);
    let energy = 0;
    for (let i = s; i < e; i++) energy += samples[i] * samples[i];
    const rms = Math.sqrt(energy / Math.max(1, e - s));
    probs[w] = rms >= threshold ? 1 : 0;
  }

  return buildSpeechSegmentsFromProbs(probs, windowSec, samples.length / sampleRate, {
    threshold: 0.5,
    minSpeechSec: 0.25,
    mergeGapSec: 0.3,
  });
}

// ============================================================================
// Lazy ONNX Runtime Web Sessions (100% Client-Side, Zero Re-Download)
// ============================================================================

type OrtModule = typeof import("onnxruntime-web/wasm");

let ortPromise: Promise<OrtModule> | null = null;
let vadSessionPromise: Promise<import("onnxruntime-web/wasm").InferenceSession> | null = null;
let campplusSessionPromise: Promise<import("onnxruntime-web/wasm").InferenceSession> | null = null;

async function getOrt(): Promise<OrtModule> {
  if (!ortPromise) {
    ortPromise = import("onnxruntime-web/wasm").then((ort) => {
      ort.env.wasm.wasmPaths = getOrtWasmBasePath();
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
      return ort;
    });
  }
  return ortPromise;
}

/** Release in-memory ONNX sessions (e.g. if the user deletes a cached model). */
export function resetClientAiSessions(): void {
  vadSessionPromise = null;
  campplusSessionPromise = null;
}

async function getSileroVadSession() {
  if (!vadSessionPromise) {
    vadSessionPromise = (async () => {
      const modelBytes = await loadCachedModel("silero-vad");
      if (!modelBytes) throw new Error("SILERO_NOT_CACHED");
      const ort = await getOrt();
      return ort.InferenceSession.create(new Uint8Array(modelBytes), {
        executionProviders: ["wasm"],
      });
    })().catch((err) => {
      vadSessionPromise = null;
      throw err;
    });
  }
  return vadSessionPromise;
}

async function getCampplusSession() {
  if (!campplusSessionPromise) {
    campplusSessionPromise = (async () => {
      const modelBytes = await loadCachedModel("campplus-sv");
      if (!modelBytes) throw new Error("CAMPPLUS_NOT_CACHED");
      const ort = await getOrt();
      return ort.InferenceSession.create(new Uint8Array(modelBytes), {
        executionProviders: ["wasm"],
      });
    })().catch((err) => {
      campplusSessionPromise = null;
      throw err;
    });
  }
  return campplusSessionPromise;
}

/** Run Silero VAD v5 locally on mono PCM and return detected speech segments. */
export async function runSileroVad(
  samples: Float32Array,
  sampleRate: number,
  options?: { threshold?: number }
): Promise<SpeechSegment[]> {
  const session = await getSileroVadSession();
  const ort = await getOrt();
  const pcm16k = resampleMonoLinear(samples, sampleRate, AI_SAMPLE_RATE);

  const WINDOW = 512;
  const CONTEXT = 64;
  const totalFrames = Math.ceil(pcm16k.length / WINDOW);
  const probs = new Float32Array(totalFrames);

  let stateTensor: import("onnxruntime-web/wasm").Tensor = new ort.Tensor(
    "float32",
    new Float32Array(2 * 1 * 128),
    [2, 1, 128]
  );
  const srTensor = new ort.Tensor("int64", BigInt64Array.from([BigInt(AI_SAMPLE_RATE)]), [1]);
  const rolling = new Float32Array(CONTEXT + WINDOW);

  for (let frameIdx = 0; frameIdx < totalFrames; frameIdx++) {
    const start = frameIdx * WINDOW;
    rolling.copyWithin(0, WINDOW, WINDOW + CONTEXT);
    const chunk = pcm16k.subarray(start, Math.min(pcm16k.length, start + WINDOW));
    rolling.fill(0, CONTEXT);
    rolling.set(chunk, CONTEXT);

    const inputTensor = new ort.Tensor("float32", rolling.slice(), [1, CONTEXT + WINDOW]);
    const results = await session.run({
      input: inputTensor,
      state: stateTensor,
      sr: srTensor,
    });

    const outData = results.output?.data as Float32Array | undefined;
    probs[frameIdx] = outData ? outData[0] : 0;
    if (results.stateN) {
      stateTensor = results.stateN;
    }
  }

  return buildSpeechSegmentsFromProbs(probs, WINDOW / AI_SAMPLE_RATE, samples.length / sampleRate, {
    threshold: options?.threshold ?? 0.45,
  });
}

/** Run Silero VAD v5 and cleanly mute non-speech noise segments. */
export async function runNeuralSpeechGate(
  samples: Float32Array,
  sampleRate: number
): Promise<{ samples: Float32Array; segments: SpeechSegment[] }> {
  const segments = await runSileroVad(samples, sampleRate);
  if (segments.length === 0) {
    return { samples: new Float32Array(samples), segments: [] };
  }
  const masked = applySpeechSegmentsMask(samples, sampleRate, segments, { floorGain: 0.012, rampMs: 18 });
  return { samples: masked, segments };
}

/** Extract a 192-dim L2-normalized speaker embedding using cached local CAM++ ONNX. */
export async function extractSpeakerEmbedding(samples: Float32Array, sampleRate: number): Promise<Float32Array> {
  const session = await getCampplusSession();
  const ort = await getOrt();
  const pcm16k = resampleMonoLinear(samples, sampleRate, AI_SAMPLE_RATE);
  const { data, frames } = extractKaldiFbank80(pcm16k);

  const inputName = session.inputNames[0] || "fbank";
  const inputTensor = new ort.Tensor("float32", data, [1, frames, NUM_MEL_BINS]);
  const results = await session.run({ [inputName]: inputTensor });
  const outputName = session.outputNames[0];
  const raw = results[outputName]?.data as Float32Array;
  return l2Normalize(new Float32Array(raw));
}

/** Split long segments into manageable ~1.8s sub-windows so speaker switches without pauses are caught too. */
function splitLongSegments(segments: readonly SpeechSegment[], maxWindowSec = 1.8): SpeechSegment[] {
  const out: SpeechSegment[] = [];
  for (const seg of segments) {
    const dur = seg.endSec - seg.startSec;
    if (dur <= maxWindowSec * 1.35) {
      out.push(seg);
      continue;
    }
    const parts = Math.ceil(dur / maxWindowSec);
    const step = dur / parts;
    for (let i = 0; i < parts; i++) {
      out.push({
        startSec: seg.startSec + i * step,
        endSec: seg.startSec + (i + 1) * step,
        confidence: seg.confidence,
      });
    }
  }
  return out;
}

/**
 * Keep only segments whose CAM++ speaker embedding matches the user's locally enrolled voiceprint,
 * smoothly muting segments spoken by other people.
 */
export async function runVoiceprintIsolation(
  samples: Float32Array,
  sampleRate: number,
  targetEmbedding: readonly number[],
  options?: { threshold?: number; useSileroVadIfCached?: boolean }
): Promise<VoiceprintFilterResult> {
  const threshold = options?.threshold ?? 0.36;

  let baseSegments: SpeechSegment[];
  const hasSilero = options?.useSileroVadIfCached !== false && (await loadCachedModel("silero-vad")) !== null;
  if (hasSilero) {
    baseSegments = await runSileroVad(samples, sampleRate);
  } else {
    baseSegments = detectEnergySpeechSegments(samples, sampleRate);
  }

  const chunks = splitLongSegments(baseSegments);
  if (chunks.length === 0) {
    return { samples: new Float32Array(samples), keptSegments: 0, mutedSegments: 0, totalSegments: 0 };
  }

  const kept: SpeechSegment[] = [];
  let mutedSegments = 0;

  for (const chunk of chunks) {
    const s = Math.max(0, Math.floor(chunk.startSec * sampleRate));
    const e = Math.min(samples.length, Math.ceil(chunk.endSec * sampleRate));
    const slice = samples.subarray(s, e);
    // Skip checking ultra-tiny < 220ms blips (too short for reliable voiceprint) -> keep gently
    if (slice.length < sampleRate * 0.22) {
      kept.push(chunk);
      continue;
    }
    const emb = await extractSpeakerEmbedding(slice, sampleRate);
    const score = cosineSimilarity(emb, targetEmbedding);
    if (score >= threshold) {
      kept.push(chunk);
    } else {
      mutedSegments++;
    }
  }

  const masked = applySpeechSegmentsMask(samples, sampleRate, kept, { floorGain: 0.008, rampMs: 22 });
  return {
    samples: masked,
    keptSegments: kept.length,
    mutedSegments,
    totalSegments: chunks.length,
  };
}

// ============================================================================
// Offline Post-Recording DeepFilterNet3 Studio Pass (Zero Real-Time Stutter!)
// ============================================================================

interface DeepFilterCoreModule {
  initSync: (input: { module: BufferSource | WebAssembly.Module }) => unknown;
  VoiceClarityWasm: new () => {
    readonly frame_size: number;
    set_enabled: (enabled: boolean) => void;
    set_attenuation_limit_db: (db: number) => void;
    set_presence_gain_db: (db: number) => void;
    process: (frame: Float32Array) => void;
    free: () => void;
  };
}

let dfCorePromise: Promise<DeepFilterCoreModule> | null = null;
let dfCoreInitialized = false;

/**
 * Run DeepFilterNet3 offline across a recorded clip at 48 kHz using our locally cached WASM.
 * Unlike live recording, offline processing never drops frames even on slow tablets.
 */
export async function runOfflineDeepFilterDenoise(
  samples: Float32Array,
  sampleRate: number,
  options?: { attenuationLimitDb?: number; presenceGainDb?: number }
): Promise<Float32Array> {
  const wasmBuffer = await loadCachedModel("deepfilternet3");
  if (!wasmBuffer) {
    throw new Error("DEEPFILTER_NOT_CACHED");
  }

  if (!dfCorePromise) {
    const coreUrl = getDeepFilterCoreJsUrl();
    dfCorePromise = import(/* @vite-ignore */ coreUrl) as Promise<DeepFilterCoreModule>;
  }
  const coreMod = await dfCorePromise;
  if (!dfCoreInitialized) {
    coreMod.initSync({ module: wasmBuffer.slice(0) });
    dfCoreInitialized = true;
  }

  const pcm48k = resampleMonoLinear(samples, sampleRate, 48000);
  const instance = new coreMod.VoiceClarityWasm();
  try {
    instance.set_enabled(true);
    instance.set_attenuation_limit_db(options?.attenuationLimitDb ?? 100);
    instance.set_presence_gain_db(options?.presenceGainDb ?? 2);

    const frameSize = instance.frame_size || 480;
    const output48k = new Float32Array(pcm48k.length);
    const frame = new Float32Array(frameSize);

    for (let offset = 0; offset < pcm48k.length; offset += frameSize) {
      const remaining = Math.min(frameSize, pcm48k.length - offset);
      frame.fill(0);
      frame.set(pcm48k.subarray(offset, offset + remaining));
      instance.process(frame);
      output48k.set(frame.subarray(0, remaining), offset);
    }

    return sampleRate === 48000 ? output48k : resampleMonoLinear(output48k, 48000, sampleRate);
  } finally {
    instance.free();
  }
}
