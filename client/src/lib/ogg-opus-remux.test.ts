import { describe, expect, it } from "vitest";
import {
  demuxWebmOpus,
  getOpusPacketDurationSamples,
  oggCrc32,
  optimizeRecordingForVoiceNote,
  remuxWebmOpusBytesToOgg,
} from "./ogg-opus-remux";

function concat(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

function ebmlSize(n: number): Uint8Array {
  if (n < 127) return new Uint8Array([0x80 | n]);
  if (n < 16383) return new Uint8Array([0x40 | (n >> 8), n & 0xff]);
  throw new Error("Test helper only supports sizes < 16383");
}

function ebmlElement(idBytes: number[], payload: Uint8Array): Uint8Array {
  return concat(new Uint8Array(idBytes), ebmlSize(payload.length), payload);
}

function makeFakeWebmOpus(packets: Uint8Array[], channels = 1, preSkip = 312): Uint8Array {
  const opusHead = new Uint8Array(19);
  for (let i = 0; i < 8; i++) opusHead[i] = "OpusHead".charCodeAt(i);
  opusHead[8] = 1;
  opusHead[9] = channels;
  const view = new DataView(opusHead.buffer);
  view.setUint16(10, preSkip, true);
  view.setUint32(12, 48000, true);

  const trackEntry = ebmlElement(
    [0xae],
    concat(
      ebmlElement([0xd7], new Uint8Array([1])),
      ebmlElement([0x86], new TextEncoder().encode("A_OPUS")),
      ebmlElement([0x63, 0xa2], opusHead)
    )
  );
  const tracks = ebmlElement([0x16, 0x54, 0xae, 0x6b], trackEntry);

  const simpleBlocks = packets.map((pkt, idx) => {
    const tc = idx * 20;
    const header = new Uint8Array([0x81, (tc >> 8) & 0xff, tc & 0xff, 0x80]); // track 1, timecode, keyframe, no lacing
    return ebmlElement([0xa3], concat(header, pkt));
  });

  // Unknown-size Cluster & Segment, just like Chrome's live MediaRecorder output!
  const clusterHeader = new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const segmentHeader = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const ebmlHeader = ebmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array([0x42, 0x86, 0x81, 0x01]));

  return concat(ebmlHeader, segmentHeader, tracks, clusterHeader, ...simpleBlocks);
}

function parseOggPages(bytes: Uint8Array) {
  const pages: Array<{
    headerType: number;
    granulePosition: bigint;
    serialNumber: number;
    sequenceNumber: number;
    checksumValid: boolean;
    payload: Uint8Array;
  }> = [];
  let offset = 0;
  while (offset < bytes.length) {
    expect(String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])).toBe("OggS");
    const headerType = bytes[offset + 5];
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset);
    const granulePosition = view.getBigUint64(6, true);
    const serialNumber = view.getUint32(14, true);
    const sequenceNumber = view.getUint32(18, true);
    const storedCrc = view.getUint32(22, true);
    const segCount = bytes[offset + 26];
    let payloadLen = 0;
    for (let i = 0; i < segCount; i++) payloadLen += bytes[offset + 27 + i];
    const pageLen = 27 + segCount + payloadLen;

    const copy = bytes.slice(offset, offset + pageLen);
    copy[22] = 0;
    copy[23] = 0;
    copy[24] = 0;
    copy[25] = 0;
    const computedCrc = oggCrc32(copy);

    pages.push({
      headerType,
      granulePosition,
      serialNumber,
      sequenceNumber,
      checksumValid: computedCrc === storedCrc,
      payload: bytes.subarray(offset + 27 + segCount, offset + pageLen),
    });
    offset += pageLen;
  }
  return pages;
}

describe("getOpusPacketDurationSamples", () => {
  it("computes 48 kHz sample durations from Opus TOC bytes", () => {
    // config 1 = SILK NB 20ms (960 samples), c = 0 (1 frame) -> 0x08
    expect(getOpusPacketDurationSamples(new Uint8Array([0x08, 0xaa]))).toBe(960);
    // config 0 = SILK NB 10ms (480 samples), c = 1 (2 frames) -> 0x01
    expect(getOpusPacketDurationSamples(new Uint8Array([0x01, 0xaa]))).toBe(960);
    // config 16 = CELT 2.5ms (120 samples), c = 3 (4 frames in byte 1)
    expect(getOpusPacketDurationSamples(new Uint8Array([0x83, 0x04]))).toBe(480);
  });
});

describe("WebM Opus -> Ogg Opus remuxer", () => {
  it("demuxes unknown-size Chrome-style WebM Opus and builds valid RFC 7845 Ogg pages with clean voice tags", () => {
    // 3 Opus packets of 20ms (config=1, c=0 -> TOC 0x08)
    const pkt1 = new Uint8Array([0x08, 0x11, 0x22, 0x33]);
    const pkt2 = new Uint8Array(300).fill(0x44);
    pkt2[0] = 0x08;
    const pkt3 = new Uint8Array([0x08, 0x55, 0x66]);

    const webm = makeFakeWebmOpus([pkt1, pkt2, pkt3], 1, 312);
    const demuxed = demuxWebmOpus(webm);
    expect(demuxed.packets).toHaveLength(3);
    expect(demuxed.opusHead).not.toBeNull();

    const ogg = remuxWebmOpusBytesToOgg(webm, 0x12345678);
    expect(ogg).not.toBeNull();

    const pages = parseOggPages(ogg!);
    expect(pages).toHaveLength(3);
    expect(pages.every((p) => p.checksumValid)).toBe(true);

    // Page 0: BOS OpusHead
    expect(pages[0].headerType).toBe(0x02);
    expect(pages[0].granulePosition).toBe(0n);
    expect(new TextDecoder().decode(pages[0].payload.subarray(0, 8))).toBe("OpusHead");
    expect(pages[0].payload[9]).toBe(1); // mono

    // Page 1: Clean OpusTags with 0 user comments (no music tags!)
    expect(pages[1].headerType).toBe(0x00);
    expect(pages[1].granulePosition).toBe(0n);
    expect(new TextDecoder().decode(pages[1].payload.subarray(0, 8))).toBe("OpusTags");
    const tagsView = new DataView(pages[1].payload.buffer, pages[1].payload.byteOffset);
    const vendorLen = tagsView.getUint32(8, true);
    const commentCount = tagsView.getUint32(12 + vendorLen, true);
    expect(commentCount).toBe(0);

    // Page 2: EOS audio page with exact granule = preSkip (312) + 3 * 960 = 3192
    expect(pages[2].headerType).toBe(0x04);
    expect(pages[2].granulePosition).toBe(3192n);
    expect(pages[2].payload).toEqual(concat(pkt1, pkt2, pkt3));
  });

  it("returns null for non-WebM or empty input and optimizeRecordingForVoiceNote converts WebM Blob to audio/ogg", async () => {
    expect(remuxWebmOpusBytesToOgg(new Uint8Array([1, 2, 3]))).toBeNull();

    const webm = makeFakeWebmOpus([new Uint8Array([0x08, 0xaa, 0xbb])]);
    const webmBlob = new Blob([webm.buffer as ArrayBuffer], { type: "audio/webm;codecs=opus" });
    const voiceBlob = await optimizeRecordingForVoiceNote(webmBlob);
    expect(voiceBlob.type).toBe("audio/ogg; codecs=opus");

    const mp4Blob = new Blob([new Uint8Array([0, 0, 0, 24])], { type: "audio/mp4" });
    expect(await optimizeRecordingForVoiceNote(mp4Blob)).toBe(mp4Blob);
  });
});
