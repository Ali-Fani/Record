/**
 * Smooth Voice-Proximity Noise Gate AudioWorkletProcessor.
 * Uses hysteresis + hold time + exponential attack/release gain smoothing
 * so distant background chatter and room noise fade cleanly to silence
 * between the main speaker's phrases without clicks or clipped consonants.
 */
class VoiceGateProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options?.processorOptions ?? {};
    this.alive = true;
    this.enabled = opts.enabled ?? false;
    this.openThreshold = this.dbToLinear(opts.openThresholdDb ?? -40);
    this.closeThreshold = this.dbToLinear(opts.closeThresholdDb ?? -46);
    this.holdFrames = this.msToFrames(opts.holdMs ?? 280);
    this.attackCoeff = this.msToCoeff(opts.attackMs ?? 4);
    this.releaseCoeff = this.msToCoeff(opts.releaseMs ?? 120);
    this.floorGain = typeof opts.floorGain === "number" ? opts.floorGain : 0;

    this.state = 0; // 0 = CLOSED, 1 = OPEN, 2 = HOLD
    this.holdCounter = 0;
    this.currentGain = this.enabled ? this.floorGain : 1;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "destroy") {
        this.alive = false;
        return;
      }
      if (msg.type === "config") {
        if (typeof msg.enabled === "boolean") this.enabled = msg.enabled;
        if (typeof msg.openThresholdDb === "number") this.openThreshold = this.dbToLinear(msg.openThresholdDb);
        if (typeof msg.closeThresholdDb === "number") this.closeThreshold = this.dbToLinear(msg.closeThresholdDb);
        if (typeof msg.holdMs === "number") this.holdFrames = this.msToFrames(msg.holdMs);
        if (typeof msg.attackMs === "number") this.attackCoeff = this.msToCoeff(msg.attackMs);
        if (typeof msg.releaseMs === "number") this.releaseCoeff = this.msToCoeff(msg.releaseMs);
        if (typeof msg.floorGain === "number") this.floorGain = msg.floorGain;
        if (!this.enabled) {
          this.state = 1;
        }
      }
    };
  }

  dbToLinear(db) {
    return Math.pow(10, db / 20);
  }

  msToFrames(ms) {
    const rate = typeof sampleRate === "number" && sampleRate > 0 ? sampleRate : 48000;
    return Math.max(1, Math.ceil((ms / 1000) * (rate / 128)));
  }

  msToCoeff(ms) {
    const rate = typeof sampleRate === "number" && sampleRate > 0 ? sampleRate : 48000;
    const samples = Math.max(1, (ms / 1000) * rate);
    return 1 - Math.exp(-1 / samples);
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return this.alive;

    const channelCount = Math.min(input ? input.length : 0, output.length);
    if (channelCount === 0) {
      for (let ch = 0; ch < output.length; ch++) {
        output[ch].fill(0);
      }
      return this.alive;
    }

    const frameLength = output[0].length;
    if (!this.enabled) {
      this.currentGain = 1;
      for (let ch = 0; ch < channelCount; ch++) {
        output[ch].set(input[ch]);
      }
      return this.alive;
    }

    // Average RMS across active channels
    let rmsSum = 0;
    for (let ch = 0; ch < channelCount; ch++) {
      const samples = input[ch];
      let energy = 0;
      for (let i = 0; i < frameLength; i++) {
        const s = samples[i];
        energy += s * s;
      }
      rmsSum += Math.sqrt(energy / frameLength);
    }
    const rms = rmsSum / channelCount;

    if (this.state === 0) {
      if (rms >= this.openThreshold) {
        this.state = 1;
        this.holdCounter = 0;
      }
    } else if (this.state === 1) {
      if (rms < this.closeThreshold) {
        this.state = 2;
        this.holdCounter = 0;
      }
    } else {
      if (rms >= this.closeThreshold) {
        this.state = 1;
        this.holdCounter = 0;
      } else {
        this.holdCounter++;
        if (this.holdCounter >= this.holdFrames) {
          this.state = 0;
        }
      }
    }

    const targetGain = this.state === 0 ? this.floorGain : 1;
    const coeff = targetGain > this.currentGain ? this.attackCoeff : this.releaseCoeff;
    let gain = this.currentGain;

    for (let i = 0; i < frameLength; i++) {
      gain += (targetGain - gain) * coeff;
      for (let ch = 0; ch < channelCount; ch++) {
        output[ch][i] = input[ch][i] * gain;
      }
    }
    this.currentGain = gain;

    return this.alive;
  }
}

registerProcessor("voicenote-voice-gate", VoiceGateProcessor);
