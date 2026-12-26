import { afterEach, describe, expect, it, vi } from "vitest";

const { mockLoadRnnoise, mockRnnoiseNodes } = vi.hoisted(() => ({
  mockLoadRnnoise: vi.fn(),
  mockRnnoiseNodes: [] as Array<{
    context: unknown;
    options: unknown;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock("@sapphi-red/web-noise-suppressor", () => {
  class MockRnnoiseWorkletNode {
    context: unknown;
    options: unknown;
    connect = vi.fn();
    disconnect = vi.fn();
    destroy = vi.fn();
    constructor(context: unknown, options: unknown) {
      this.context = context;
      this.options = options;
      mockRnnoiseNodes.push(this);
    }
  }
  return {
    loadRnnoise: mockLoadRnnoise,
    RnnoiseWorkletNode: MockRnnoiseWorkletNode,
  };
});

import {
  createRecordingAudioPipeline,
  DEEPFILTER_STRENGTH_PRESETS,
  getMicrophoneConstraints,
  HIGHPASS_CUTOFF_HZ,
  isNeuralDenoiseSupported,
  isValidWasmBinary,
  loadAudioFilterPreferences,
  NEURAL_SAMPLE_RATE,
  saveAudioFilterPreferences,
  VOICE_GATE_PRESETS,
} from "./audio-pipeline";

describe("isNeuralDenoiseSupported", () => {
  it("returns true when AudioContext, createMediaStreamDestination, AudioWorkletNode, and WebAssembly compile/instantiate exist", () => {
    class FakeAudioContext {
      createMediaStreamDestination() {
        return {};
      }
    }
    expect(
      isNeuralDenoiseSupported({
        AudioContext: FakeAudioContext,
        AudioWorkletNode: class {},
        WebAssembly: { instantiate: () => Promise.resolve(), compile: () => Promise.resolve() },
      })
    ).toBe(true);
  });

  it("returns false when AudioWorkletNode or WebAssembly.compile is missing", () => {
    class FakeAudioContext {
      createMediaStreamDestination() {
        return {};
      }
    }
    expect(
      isNeuralDenoiseSupported({
        AudioContext: FakeAudioContext,
        WebAssembly: { instantiate: () => Promise.resolve(), compile: () => Promise.resolve() },
      })
    ).toBe(false);
    expect(
      isNeuralDenoiseSupported({
        AudioContext: FakeAudioContext,
        AudioWorkletNode: class {},
        WebAssembly: { instantiate: () => Promise.resolve() },
      })
    ).toBe(false);
  });
});

describe("isValidWasmBinary", () => {
  it("accepts a buffer starting with the WASM magic header and rejects HTML/truncated buffers", () => {
    expect(isValidWasmBinary(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).buffer)).toBe(true);
    expect(isValidWasmBinary(new TextEncoder().encode("<!doctype html>").buffer)).toBe(false);
    expect(isValidWasmBinary(new Uint8Array([0x00, 0x61]).buffer)).toBe(false);
  });
});

describe("getMicrophoneConstraints", () => {
  it("disables browser noiseSuppression and autoGainControl when neural denoise is active", () => {
    expect(
      getMicrophoneConstraints({
        engine: "deepfilternet",
        deepFilterStrength: "strong",
        voiceGate: "gentle",
        noiseReduction: true,
        echoCancellation: true,
      })
    ).toEqual({
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 1 },
    });
  });

  it("uses browser noiseSuppression and autoGainControl when neural denoise is off", () => {
    expect(
      getMicrophoneConstraints({
        engine: "off",
        deepFilterStrength: "strong",
        voiceGate: "off",
        noiseReduction: true,
        echoCancellation: false,
      })
    ).toEqual({
      echoCancellation: false,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: { ideal: 1 },
    });
  });
});

describe("audio filter preferences persistence", () => {
  it("defaults to DeepFilterNet3 strong + gentle voice gate when supported", () => {
    expect(loadAudioFilterPreferences(true, null)).toEqual({
      engine: "deepfilternet",
      deepFilterStrength: "strong",
      voiceGate: "gentle",
      noiseReduction: true,
      echoCancellation: true,
    });
    expect(loadAudioFilterPreferences(false, null)).toEqual({
      engine: "off",
      deepFilterStrength: "strong",
      voiceGate: "gentle",
      noiseReduction: true,
      echoCancellation: true,
    });
  });

  it("round-trips saved preferences and sanitizes invalid values", () => {
    const data = new Map<string, string>();
    const memoryStorage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
    };

    saveAudioFilterPreferences(
      {
        engine: "rnnoise",
        deepFilterStrength: "max",
        voiceGate: "strong",
        noiseReduction: false,
        echoCancellation: true,
      },
      memoryStorage
    );

    expect(loadAudioFilterPreferences(true, memoryStorage)).toEqual({
      engine: "rnnoise",
      deepFilterStrength: "max",
      voiceGate: "strong",
      noiseReduction: false,
      echoCancellation: true,
    });
    expect(loadAudioFilterPreferences(false, memoryStorage).engine).toBe("off");
  });
});

describe("createRecordingAudioPipeline", () => {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  const originalWasmCompile = WebAssembly.compile;

  afterEach(() => {
    mockLoadRnnoise.mockReset();
    mockRnnoiseNodes.length = 0;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
    globalThis.fetch = originalFetch;
    WebAssembly.compile = originalWasmCompile;
  });

  function installFakeWebAudio(options?: { failWorkletUrl?: string }) {
    const sourceNode = { connect: vi.fn(), disconnect: vi.fn() };
    const highpassNode = {
      type: "",
      frequency: { value: 0 },
      Q: { value: 0 },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    const analyserNode = { fftSize: 0, smoothingTimeConstant: 0, connect: vi.fn(), disconnect: vi.fn() };
    const destTrackStop = vi.fn();
    const destStream = { id: "clean-stream", getTracks: () => [{ stop: destTrackStop }] } as unknown as MediaStream;
    const destinationNode = { stream: destStream };
    const speakerDestination = { id: "speaker-destination" };
    const workletNodes: Array<{
      name: string;
      options: unknown;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
      port: { postMessage: ReturnType<typeof vi.fn> };
    }> = [];

    const addModule = vi.fn(async (url: string) => {
      if (options?.failWorkletUrl && url.includes(options.failWorkletUrl)) {
        throw new Error(`Failed module ${url}`);
      }
    });
    const resume = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    let createdWithOptions: unknown;

    class FakeAudioContext {
      state = "running";
      destination = speakerDestination;
      audioWorklet = { addModule };
      constructor(opts?: unknown) {
        createdWithOptions = opts;
      }
      createMediaStreamSource() {
        return sourceNode;
      }
      createBiquadFilter() {
        return highpassNode;
      }
      createAnalyser() {
        return analyserNode;
      }
      createMediaStreamDestination() {
        return destinationNode;
      }
      resume = resume;
      close = close;
    }

    class FakeAudioWorkletNode {
      name: string;
      options: unknown;
      connect = vi.fn();
      disconnect = vi.fn();
      port = { postMessage: vi.fn() };
      constructor(_ctx: unknown, name: string, opts?: unknown) {
        this.name = name;
        this.options = opts;
        workletNodes.push(this);
      }
    }

    (globalThis as { window?: unknown }).window = {
      AudioContext: FakeAudioContext,
      AudioWorkletNode: FakeAudioWorkletNode,
      WebAssembly: { instantiate: () => Promise.resolve(), compile: () => Promise.resolve({}) },
    };
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = FakeAudioWorkletNode;

    return {
      sourceNode,
      highpassNode,
      analyserNode,
      destinationNode,
      destStream,
      destTrackStop,
      speakerDestination,
      workletNodes,
      addModule,
      close,
      getCreatedWithOptions: () => createdWithOptions,
    };
  }

  it("wires mic -> 85Hz high-pass -> DeepFilterNet3 -> VoiceGate -> Analyser -> Destination without speaker monitoring", async () => {
    const validWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).buffer;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => validWasm,
    }) as unknown as typeof fetch;
    WebAssembly.compile = vi.fn().mockResolvedValue({ mockModule: true }) as unknown as typeof WebAssembly.compile;

    const env = installFakeWebAudio();
    const rawStream = { id: "raw-mic" } as unknown as MediaStream;

    const pipeline = await createRecordingAudioPipeline(rawStream, {
      engine: "deepfilternet",
      deepFilterStrength: "max",
      voiceGate: "strong",
    });

    expect(env.getCreatedWithOptions()).toEqual({ sampleRate: NEURAL_SAMPLE_RATE });
    expect(pipeline.activeEngine).toBe("deepfilternet");
    expect(pipeline.fallbackReason).toBeNull();
    expect(pipeline.recordingStream).toBe(env.destStream);
    expect(env.highpassNode.type).toBe("highpass");
    expect(env.highpassNode.frequency.value).toBe(HIGHPASS_CUTOFF_HZ);

    const dfNode = env.workletNodes.find((n) => n.name === "voice-clarity-processor")!;
    const gateNode = env.workletNodes.find((n) => n.name === "voicenote-voice-gate")!;
    expect(dfNode).toBeDefined();
    expect(gateNode).toBeDefined();
    expect((dfNode.options as { processorOptions: { attenuationLimitDb: number } }).processorOptions.attenuationLimitDb).toBe(
      DEEPFILTER_STRENGTH_PRESETS.max.attenuationLimitDb
    );

    expect(env.sourceNode.connect).toHaveBeenCalledWith(env.highpassNode);
    expect(env.highpassNode.connect).toHaveBeenCalledWith(dfNode);
    expect(dfNode.connect).toHaveBeenCalledWith(gateNode);
    expect(gateNode.connect).toHaveBeenCalledWith(env.analyserNode);
    expect(env.analyserNode.connect).toHaveBeenCalledWith(env.destinationNode);
    expect(env.analyserNode.connect).not.toHaveBeenCalledWith(env.speakerDestination);

    // Live gate adjustment
    expect(pipeline.setVoiceGate("gentle")).toBe(true);
    expect(gateNode.port.postMessage).toHaveBeenCalledWith({
      type: "config",
      ...VOICE_GATE_PRESETS.gentle,
    });

    // Cleanup destroys both worklets and closes context
    pipeline.cleanup();
    expect(dfNode.port.postMessage).toHaveBeenCalledWith({ type: "destroy" });
    expect(gateNode.port.postMessage).toHaveBeenCalledWith({ type: "destroy" });
    expect(env.destTrackStop).toHaveBeenCalledTimes(1);
    expect(env.close).toHaveBeenCalledTimes(1);
  });

  it("falls back automatically from DeepFilterNet3 to RNNoise when DeepFilterNet3 worklet fails", async () => {
    const validWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).buffer;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => validWasm,
    }) as unknown as typeof fetch;
    WebAssembly.compile = vi.fn().mockResolvedValue({ mockModule: true }) as unknown as typeof WebAssembly.compile;
    mockLoadRnnoise.mockResolvedValue(validWasm);

    const env = installFakeWebAudio({ failWorkletUrl: "voiceClarity.worklet.js" });
    const rawStream = { id: "raw-mic" } as unknown as MediaStream;

    const pipeline = await createRecordingAudioPipeline(rawStream, {
      engine: "deepfilternet",
      deepFilterStrength: "strong",
      voiceGate: "gentle",
    });

    expect(pipeline.activeEngine).toBe("rnnoise");
    expect(pipeline.fallbackReason).toContain("voiceClarity.worklet.js");
    expect(pipeline.recordingStream).toBe(env.destStream);
    expect(mockRnnoiseNodes).toHaveLength(1);

    pipeline.cleanup();
    expect(mockRnnoiseNodes[0].destroy).toHaveBeenCalledTimes(1);
  });
});
