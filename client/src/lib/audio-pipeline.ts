import { loadRnnoise, RnnoiseWorkletNode } from "@sapphi-red/web-noise-suppressor";
import rnnoiseWorkletUrl from "@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url";
import rnnoiseWasmUrl from "@sapphi-red/web-noise-suppressor/rnnoise.wasm?url";
import rnnoiseSimdWasmUrl from "@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url";
import { downloadModelToCache, loadCachedModel, type DownloadProgress } from "./model-store";
import voiceGateWorkletUrl from "./voice-gate.worklet.js?url";

export const NEURAL_SAMPLE_RATE = 48000;
export const RNNOISE_MAX_CHANNELS = 2;
export const HIGHPASS_CUTOFF_HZ = 85;
const BASE_URL = (import.meta.env?.BASE_URL || "/").replace(/\/?$/, "/");
export const DEEPFILTER_WORKLET_URL = `${BASE_URL}deepfilternet/voiceClarity.worklet.js`;
export const DEEPFILTER_WASM_URL = `${BASE_URL}deepfilternet/denoise_voice_core_bg.wasm`;

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d] as const;
const PREFS_STORAGE_KEY = "voicenote:audio-filters:v2";

export type NoiseEngine = "deepfilternet" | "rnnoise" | "off";
export type DeepFilterStrength = "balanced" | "strong" | "max";
export type VoiceGateMode = "off" | "gentle" | "strong";

export interface AudioFilterPreferences {
  engine: NoiseEngine;
  deepFilterStrength: DeepFilterStrength;
  voiceGate: VoiceGateMode;
  noiseReduction: boolean;
  echoCancellation: boolean;
}

export const DEEPFILTER_STRENGTH_PRESETS: Record<
  DeepFilterStrength,
  { attenuationLimitDb: number; presenceGainDb: number }
> = {
  balanced: { attenuationLimitDb: 45, presenceGainDb: 2 },
  strong: { attenuationLimitDb: 80, presenceGainDb: 3 },
  max: { attenuationLimitDb: 100, presenceGainDb: 4 },
};

export interface VoiceGateConfig {
  enabled: boolean;
  openThresholdDb: number;
  closeThresholdDb: number;
  holdMs: number;
  attackMs: number;
  releaseMs: number;
  floorGain: number;
}

export const VOICE_GATE_PRESETS: Record<VoiceGateMode, VoiceGateConfig> = {
  off: {
    enabled: false,
    openThresholdDb: -60,
    closeThresholdDb: -66,
    holdMs: 280,
    attackMs: 4,
    releaseMs: 120,
    floorGain: 0,
  },
  gentle: {
    enabled: true,
    openThresholdDb: -40,
    closeThresholdDb: -46,
    holdMs: 280,
    attackMs: 4,
    releaseMs: 120,
    floorGain: 0,
  },
  strong: {
    enabled: true,
    openThresholdDb: -30,
    closeThresholdDb: -36,
    holdMs: 220,
    attackMs: 4,
    releaseMs: 100,
    floorGain: 0,
  },
};

export interface SupportCheckEnv {
  AudioContext?: unknown;
  AudioWorkletNode?: unknown;
  WebAssembly?: { instantiate?: unknown; compile?: unknown };
}

/** Check whether the current browser can run neural AudioWorklet noise suppression. */
export function isNeuralDenoiseSupported(
  env: SupportCheckEnv | undefined = typeof window !== "undefined" ? window : undefined
): boolean {
  if (!env) return false;
  const AudioContextCtor = env.AudioContext as typeof AudioContext | undefined;
  const hasAudioContext = typeof AudioContextCtor === "function";
  const hasWorkletNode = typeof env.AudioWorkletNode === "function";
  const hasWasm =
    typeof env.WebAssembly === "object" &&
    env.WebAssembly !== null &&
    typeof env.WebAssembly.instantiate === "function" &&
    typeof env.WebAssembly.compile === "function";
  const hasMediaStreamDest =
    hasAudioContext && typeof AudioContextCtor.prototype?.createMediaStreamDestination === "function";
  return hasAudioContext && hasWorkletNode && hasWasm && hasMediaStreamDest;
}

/** Verify that a loaded binary buffer starts with the WebAssembly magic header (\0asm). */
export function isValidWasmBinary(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < WASM_MAGIC.length) return false;
  const header = new Uint8Array(buffer, 0, WASM_MAGIC.length);
  return WASM_MAGIC.every((byte, index) => header[index] === byte);
}

const VALID_ENGINES: readonly NoiseEngine[] = ["deepfilternet", "rnnoise", "off"];
const VALID_STRENGTHS: readonly DeepFilterStrength[] = ["balanced", "strong", "max"];
const VALID_GATES: readonly VoiceGateMode[] = ["off", "gentle", "strong"];

/** Load persisted audio filter preferences safely from localStorage. */
export function loadAudioFilterPreferences(
  neuralSupported: boolean,
  storage?: Pick<Storage, "getItem"> | null
): AudioFilterPreferences {
  const defaults: AudioFilterPreferences = {
    engine: neuralSupported ? "deepfilternet" : "off",
    deepFilterStrength: "strong",
    voiceGate: "gentle",
    noiseReduction: true,
    echoCancellation: true,
  };
  try {
    const store = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    const raw = store?.getItem(PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<AudioFilterPreferences>;
    const engine: NoiseEngine =
      neuralSupported && parsed.engine && VALID_ENGINES.includes(parsed.engine)
        ? parsed.engine
        : neuralSupported
          ? defaults.engine
          : "off";
    const deepFilterStrength: DeepFilterStrength =
      parsed.deepFilterStrength && VALID_STRENGTHS.includes(parsed.deepFilterStrength)
        ? parsed.deepFilterStrength
        : defaults.deepFilterStrength;
    const voiceGate: VoiceGateMode =
      parsed.voiceGate && VALID_GATES.includes(parsed.voiceGate) ? parsed.voiceGate : defaults.voiceGate;
    return {
      engine,
      deepFilterStrength,
      voiceGate,
      noiseReduction: typeof parsed.noiseReduction === "boolean" ? parsed.noiseReduction : defaults.noiseReduction,
      echoCancellation:
        typeof parsed.echoCancellation === "boolean" ? parsed.echoCancellation : defaults.echoCancellation,
    };
  } catch {
    return defaults;
  }
}

/** Persist audio filter preferences safely to localStorage. */
export function saveAudioFilterPreferences(
  prefs: AudioFilterPreferences,
  storage?: Pick<Storage, "setItem"> | null
): void {
  try {
    const store = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    store?.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors in private mode or restricted sandboxes
  }
}

/**
 * Compute optimal MediaTrackConstraints for getUserMedia.
 * When a neural denoiser is active, disable browser noiseSuppression and autoGainControl:
 * - browser NS smears the noise floor and hurts neural separation
 * - browser AGC boosts mic gain during pauses, amplifying other people in the room
 */
export function getMicrophoneConstraints(prefs: AudioFilterPreferences): MediaTrackConstraints {
  if (prefs.engine !== "off") {
    return {
      echoCancellation: prefs.echoCancellation,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 1 },
    };
  }
  return {
    echoCancellation: prefs.echoCancellation,
    noiseSuppression: prefs.noiseReduction,
    autoGainControl: true,
    channelCount: { ideal: 1 },
  };
}

let cachedDeepFilterModulePromise: Promise<WebAssembly.Module> | null = null;
let cachedRnnoiseWasmPromise: Promise<ArrayBuffer> | null = null;
const preloadedUrls = new Set<string>();

/** Fetch and compile the DeepFilterNet3 WebAssembly module (reusing permanent Cache Storage). */
export async function getDeepFilterWasmModule(
  onProgress?: (progress: DownloadProgress) => void
): Promise<WebAssembly.Module> {
  if (!cachedDeepFilterModulePromise) {
    cachedDeepFilterModulePromise = (async () => {
      const cached = await loadCachedModel("deepfilternet3");
      if (cached && isValidWasmBinary(cached)) {
        onProgress?.({ loaded: cached.byteLength, total: cached.byteLength, percent: 100 });
        return WebAssembly.compile(cached);
      }
      const buffer = await downloadModelToCache("deepfilternet3", onProgress).catch(async (cacheErr) => {
        // Fallback for restricted/mocked environments without full streaming headers
        const response = await fetch(DEEPFILTER_WASM_URL);
        if (!response.ok) {
          throw cacheErr instanceof Error
            ? cacheErr
            : new Error(`Failed to fetch DeepFilterNet3 WASM (${response.status})`);
        }
        return response.arrayBuffer();
      });
      if (!isValidWasmBinary(buffer)) {
        throw new Error("Loaded DeepFilterNet3 asset is not a valid WebAssembly binary");
      }
      return WebAssembly.compile(buffer);
    })().catch((error) => {
      cachedDeepFilterModulePromise = null;
      throw error;
    });
  }
  return cachedDeepFilterModulePromise;
}

/** Fetch and cache the RNNoise WASM binary (automatically preferring SIMD when supported). */
export async function getRnnoiseWasmBinary(): Promise<ArrayBuffer> {
  if (!cachedRnnoiseWasmPromise) {
    cachedRnnoiseWasmPromise = loadRnnoise({
      url: rnnoiseWasmUrl,
      simdUrl: rnnoiseSimdWasmUrl,
    })
      .then((binary) => {
        if (!isValidWasmBinary(binary)) {
          throw new Error("Loaded RNNoise asset is not a valid WebAssembly binary");
        }
        return binary;
      })
      .catch((error) => {
        cachedRnnoiseWasmPromise = null;
        throw error;
      });
  }
  return cachedRnnoiseWasmPromise;
}

async function warmUrl(url: string): Promise<void> {
  if (preloadedUrls.has(url) || typeof fetch !== "function") return;
  const response = await fetch(url);
  if (response.ok) preloadedUrls.add(url);
}

/** Preload the selected neural engine + smooth voice gate assets for fast start and offline PWA use. */
export async function preloadNoiseEngineAssets(
  engine: NoiseEngine,
  onProgress?: (progress: DownloadProgress) => void
): Promise<boolean> {
  if (engine === "off" || !isNeuralDenoiseSupported()) return false;
  try {
    if (engine === "deepfilternet") {
      await Promise.all([
        getDeepFilterWasmModule(onProgress),
        warmUrl(DEEPFILTER_WORKLET_URL),
        warmUrl(voiceGateWorkletUrl),
      ]);
      return true;
    }
    await Promise.all([getRnnoiseWasmBinary(), warmUrl(rnnoiseWorkletUrl), warmUrl(voiceGateWorkletUrl)]);
    onProgress?.({ loaded: 1, total: 1, percent: 100 });
    return true;
  } catch {
    return false;
  }
}

export interface RecordingAudioPipeline {
  /** Stream passed to MediaRecorder (processed stream when a neural engine is active, raw mic otherwise). */
  recordingStream: MediaStream;
  /** Web Audio AnalyserNode for live level visualization (never connected to speaker output). */
  analyser: AnalyserNode | null;
  /** Which noise engine is actively processing audio in this session. */
  activeEngine: NoiseEngine;
  /** Whether the neural stage is currently bypassed or active. */
  aiBypassed: boolean;
  /** Active voice-proximity gate mode. */
  voiceGateMode: VoiceGateMode;
  /** Whether the voice gate can be adjusted live during this recording. */
  canAdjustGateLive: boolean;
  /** Present if the requested engine fell back to another engine or standard capture. */
  fallbackReason: string | null;
  /** Update the voice-proximity noise gate live during recording. */
  setVoiceGate: (mode: VoiceGateMode) => boolean;
  /** Resume the underlying AudioContext if suspended (e.g. after pause on mobile). */
  resumeContext: () => Promise<void>;
  /** Disconnect all nodes, release WASM memory, stop destination tracks, and close AudioContext. */
  cleanup: () => void;
}

function createAudioContextForRecording(prefer48kHz: boolean): AudioContext {
  const AudioContextCtor = window.AudioContext;
  if (!AudioContextCtor) {
    throw new Error("AudioContext is unavailable");
  }
  if (prefer48kHz) {
    try {
      return new AudioContextCtor({ sampleRate: NEURAL_SAMPLE_RATE });
    } catch {
      return new AudioContextCtor();
    }
  }
  return new AudioContextCtor();
}

async function createStandardPipeline(
  micStream: MediaStream,
  fallbackReason: string | null
): Promise<RecordingAudioPipeline> {
  let audioContext: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;

  try {
    audioContext = createAudioContextForRecording(false);
    analyser = audioContext.createAnalyser();
    source = audioContext.createMediaStreamSource(micStream);
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.72;
    source.connect(analyser);
    await audioContext.resume();
  } catch {
    try { source?.disconnect(); } catch { /* ignore */ }
    try { analyser?.disconnect(); } catch { /* ignore */ }
    if (audioContext && audioContext.state !== "closed") {
      void audioContext.close();
    }
    audioContext = null;
    source = null;
    analyser = null;
  }

  let cleaned = false;
  return {
    recordingStream: micStream,
    analyser,
    activeEngine: "off",
    aiBypassed: false,
    voiceGateMode: "off",
    canAdjustGateLive: false,
    fallbackReason,
    setVoiceGate: () => false,
    resumeContext: async () => {
      if (audioContext && audioContext.state === "suspended") {
        await audioContext.resume();
      }
    },
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      try { source?.disconnect(); } catch { /* ignore */ }
      try { analyser?.disconnect(); } catch { /* ignore */ }
      if (audioContext && audioContext.state !== "closed") {
        void audioContext.close();
      }
      audioContext = null;
      source = null;
      analyser = null;
    },
  };
}

async function createDeepFilterPipeline(
  micStream: MediaStream,
  strength: DeepFilterStrength,
  voiceGate: VoiceGateMode
): Promise<RecordingAudioPipeline> {
  let audioContext: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let highpass: BiquadFilterNode | null = null;
  let dfNode: AudioWorkletNode | null = null;
  let gateNode: AudioWorkletNode | null = null;
  let analyser: AnalyserNode | null = null;
  let destination: MediaStreamAudioDestinationNode | null = null;

  try {
    const wasmModule = await getDeepFilterWasmModule();
    audioContext = createAudioContextForRecording(true);
    await Promise.all([
      audioContext.audioWorklet.addModule(DEEPFILTER_WORKLET_URL),
      audioContext.audioWorklet.addModule(voiceGateWorkletUrl),
    ]);

    const preset = DEEPFILTER_STRENGTH_PRESETS[strength];
    const gatePreset = VOICE_GATE_PRESETS[voiceGate];

    source = audioContext.createMediaStreamSource(micStream);

    highpass = audioContext.createBiquadFilter();
    highpass.type = "highpass";
    highpass.frequency.value = HIGHPASS_CUTOFF_HZ;
    highpass.Q.value = 0.707;

    dfNode = new AudioWorkletNode(audioContext, "voice-clarity-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
      processorOptions: {
        wasmModule,
        enabled: true,
        attenuationLimitDb: preset.attenuationLimitDb,
        presenceGainDb: preset.presenceGainDb,
      },
    });

    gateNode = new AudioWorkletNode(audioContext, "voicenote-voice-gate", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
      processorOptions: gatePreset,
    });

    analyser = audioContext.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.72;
    destination = audioContext.createMediaStreamDestination();
    try {
      destination.channelCount = 1;
      destination.channelCountMode = "explicit";
    } catch { /* ignore if browser locks destination channel count */ }

    source.connect(highpass);
    highpass.connect(dfNode);
    dfNode.connect(gateNode);
    gateNode.connect(analyser);
    analyser.connect(destination);

    await audioContext.resume();

    let currentGate = voiceGate;
    let cleaned = false;

    return {
      recordingStream: destination.stream,
      analyser,
      activeEngine: "deepfilternet",
      aiBypassed: false,
      get voiceGateMode() {
        return currentGate;
      },
      canAdjustGateLive: true,
      fallbackReason: null,
      setVoiceGate: (mode: VoiceGateMode) => {
        if (cleaned || !gateNode) return false;
        try {
          gateNode.port.postMessage({ type: "config", ...VOICE_GATE_PRESETS[mode] });
          currentGate = mode;
          return true;
        } catch {
          return false;
        }
      },
      resumeContext: async () => {
        if (audioContext && audioContext.state === "suspended") {
          await audioContext.resume();
        }
      },
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        try { source?.disconnect(); } catch { /* ignore */ }
        try { highpass?.disconnect(); } catch { /* ignore */ }
        try { dfNode?.disconnect(); } catch { /* ignore */ }
        try { dfNode?.port.postMessage({ type: "destroy" }); } catch { /* ignore */ }
        try { gateNode?.disconnect(); } catch { /* ignore */ }
        try { gateNode?.port.postMessage({ type: "destroy" }); } catch { /* ignore */ }
        try { analyser?.disconnect(); } catch { /* ignore */ }
        try { destination?.stream.getTracks().forEach((track) => track.stop()); } catch { /* ignore */ }
        if (audioContext && audioContext.state !== "closed") {
          void audioContext.close();
        }
        audioContext = null;
        source = null;
        highpass = null;
        dfNode = null;
        gateNode = null;
        analyser = null;
        destination = null;
      },
    };
  } catch (error) {
    try { source?.disconnect(); } catch { /* ignore */ }
    try { highpass?.disconnect(); } catch { /* ignore */ }
    try { dfNode?.disconnect(); } catch { /* ignore */ }
    try { dfNode?.port.postMessage({ type: "destroy" }); } catch { /* ignore */ }
    try { gateNode?.disconnect(); } catch { /* ignore */ }
    try { gateNode?.port.postMessage({ type: "destroy" }); } catch { /* ignore */ }
    try { analyser?.disconnect(); } catch { /* ignore */ }
    try { destination?.stream.getTracks().forEach((track) => track.stop()); } catch { /* ignore */ }
    if (audioContext && audioContext.state !== "closed") {
      void audioContext.close();
    }
    throw error;
  }
}

async function createRnnoisePipeline(
  micStream: MediaStream,
  voiceGate: VoiceGateMode,
  fallbackReason: string | null
): Promise<RecordingAudioPipeline> {
  let audioContext: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let highpass: BiquadFilterNode | null = null;
  let rnnoiseNode: RnnoiseWorkletNode | null = null;
  let gateNode: AudioWorkletNode | null = null;
  let analyser: AnalyserNode | null = null;
  let destination: MediaStreamAudioDestinationNode | null = null;

  try {
    const wasmBinary = await getRnnoiseWasmBinary();
    audioContext = createAudioContextForRecording(true);
    await Promise.all([
      audioContext.audioWorklet.addModule(rnnoiseWorkletUrl),
      audioContext.audioWorklet.addModule(voiceGateWorkletUrl),
    ]);

    source = audioContext.createMediaStreamSource(micStream);

    highpass = audioContext.createBiquadFilter();
    highpass.type = "highpass";
    highpass.frequency.value = HIGHPASS_CUTOFF_HZ;
    highpass.Q.value = 0.707;

    rnnoiseNode = new RnnoiseWorkletNode(audioContext, {
      wasmBinary: wasmBinary.slice(0),
      maxChannels: RNNOISE_MAX_CHANNELS,
    });

    gateNode = new AudioWorkletNode(audioContext, "voicenote-voice-gate", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      processorOptions: VOICE_GATE_PRESETS[voiceGate],
    });

    analyser = audioContext.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.72;
    destination = audioContext.createMediaStreamDestination();
    try {
      destination.channelCount = 1;
      destination.channelCountMode = "explicit";
    } catch { /* ignore if browser locks destination channel count */ }

    source.connect(highpass);
    highpass.connect(rnnoiseNode);
    rnnoiseNode.connect(gateNode);
    gateNode.connect(analyser);
    analyser.connect(destination);

    await audioContext.resume();

    let currentGate = voiceGate;
    let cleaned = false;

    return {
      recordingStream: destination.stream,
      analyser,
      activeEngine: "rnnoise",
      aiBypassed: false,
      get voiceGateMode() {
        return currentGate;
      },
      canAdjustGateLive: true,
      fallbackReason,
      setVoiceGate: (mode: VoiceGateMode) => {
        if (cleaned || !gateNode) return false;
        try {
          gateNode.port.postMessage({ type: "config", ...VOICE_GATE_PRESETS[mode] });
          currentGate = mode;
          return true;
        } catch {
          return false;
        }
      },
      resumeContext: async () => {
        if (audioContext && audioContext.state === "suspended") {
          await audioContext.resume();
        }
      },
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        try { source?.disconnect(); } catch { /* ignore */ }
        try { highpass?.disconnect(); } catch { /* ignore */ }
        try { rnnoiseNode?.disconnect(); } catch { /* ignore */ }
        try { rnnoiseNode?.destroy(); } catch { /* ignore */ }
        try { gateNode?.disconnect(); } catch { /* ignore */ }
        try { gateNode?.port.postMessage({ type: "destroy" }); } catch { /* ignore */ }
        try { analyser?.disconnect(); } catch { /* ignore */ }
        try { destination?.stream.getTracks().forEach((track) => track.stop()); } catch { /* ignore */ }
        if (audioContext && audioContext.state !== "closed") {
          void audioContext.close();
        }
        audioContext = null;
        source = null;
        highpass = null;
        rnnoiseNode = null;
        gateNode = null;
        analyser = null;
        destination = null;
      },
    };
  } catch (error) {
    try { source?.disconnect(); } catch { /* ignore */ }
    try { highpass?.disconnect(); } catch { /* ignore */ }
    try { rnnoiseNode?.disconnect(); } catch { /* ignore */ }
    try { rnnoiseNode?.destroy(); } catch { /* ignore */ }
    try { gateNode?.disconnect(); } catch { /* ignore */ }
    try { gateNode?.port.postMessage({ type: "destroy" }); } catch { /* ignore */ }
    try { analyser?.disconnect(); } catch { /* ignore */ }
    try { destination?.stream.getTracks().forEach((track) => track.stop()); } catch { /* ignore */ }
    if (audioContext && audioContext.state !== "closed") {
      void audioContext.close();
    }
    throw error;
  }
}

/**
 * Create the Web Audio recording pipeline for a microphone stream.
 * - "deepfilternet": mic -> 85Hz HighPass -> DeepFilterNet3 (48kHz) -> Smooth Voice-Proximity Gate -> Analyser -> MediaStreamDestination
 * - "rnnoise": mic -> 85Hz HighPass -> RNNoise (48kHz) -> Smooth Voice-Proximity Gate -> Analyser -> MediaStreamDestination
 * - "off": direct micStream + AnalyserNode
 * Never connects to `audioContext.destination` so microphone audio is never played back through speakers.
 * Automatically degrades DeepFilterNet3 -> RNNoise -> direct capture if a stage fails.
 */
export async function createRecordingAudioPipeline(
  micStream: MediaStream,
  options: {
    engine: NoiseEngine;
    deepFilterStrength: DeepFilterStrength;
    voiceGate: VoiceGateMode;
  }
): Promise<RecordingAudioPipeline> {
  if (options.engine === "off" || !isNeuralDenoiseSupported()) {
    return createStandardPipeline(micStream, null);
  }

  if (options.engine === "deepfilternet") {
    try {
      return await createDeepFilterPipeline(micStream, options.deepFilterStrength, options.voiceGate);
    } catch (dfError) {
      const dfReason = dfError instanceof Error ? dfError.message : "DeepFilterNet3 failed";
      try {
        return await createRnnoisePipeline(micStream, options.voiceGate, dfReason);
      } catch (rnError) {
        const rnReason = rnError instanceof Error ? rnError.message : "RNNoise failed";
        return createStandardPipeline(micStream, `${dfReason}; ${rnReason}`);
      }
    }
  }

  try {
    return await createRnnoisePipeline(micStream, options.voiceGate, null);
  } catch (rnError) {
    const rnReason = rnError instanceof Error ? rnError.message : "RNNoise failed";
    return createStandardPipeline(micStream, rnReason);
  }
}
