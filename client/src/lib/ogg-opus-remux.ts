/**
 * Lossless WebM (Opus) -> RFC 7845 Ogg Opus (.ogg) remuxer.
 *
 * Messaging apps (Telegram, WhatsApp, Bale, etc.) treat `.webm` files as generic
 * documents/videos and stereo/tagged audio as music tracks, whereas clean mono
 * Ogg Opus (`.ogg`, `audio/ogg; codecs=opus`, no music tags) is recognized as a
 * native voice message.
 *
 * Chrome/Edge/Android MediaRecorder encodes Opus inside WebM; this module demuxes
 * the raw Opus packets from WebM and muxes them into valid Ogg Opus pages with
 * zero re-encoding and zero quality loss.
 */

const OGG_CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let r = i << 24;
  for (let j = 0; j < 8; j++) {
    r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
  }
  OGG_CRC_TABLE[i] = r >>> 0;
}

/** Standard Ogg CRC-32 (polynomial 0x04C11DB7, MSB-first, no reflection, no final XOR). */
export function oggCrc32(data: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < data.length; i++) {
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ data[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

/**
 * Compute an Opus packet's duration in 48 kHz samples from its TOC byte (RFC 6716 Section 3.1).
 */
export function getOpusPacketDurationSamples(packet: Uint8Array): number {
  if (packet.length === 0) return 0;
  const toc = packet[0];
  const config = (toc >> 3) & 0x1f;
  const frameCountCode = toc & 0x03;

  let frameSamples: number;
  if (config < 12) {
    // SILK-only: 10, 20, 40, 60 ms
    const durations = [480, 960, 1920, 2880];
    frameSamples = durations[config & 0x03];
  } else if (config < 16) {
    // Hybrid: 10, 20 ms
    frameSamples = (config & 0x01) === 0 ? 480 : 960;
  } else {
    // CELT-only: 2.5, 5, 10, 20 ms
    const durations = [120, 240, 480, 960];
    frameSamples = durations[config & 0x03];
  }

  let frameCount: number;
  if (frameCountCode === 0) {
    frameCount = 1;
  } else if (frameCountCode === 1 || frameCountCode === 2) {
    frameCount = 2;
  } else {
    if (packet.length < 2) return 0;
    frameCount = packet[1] & 0x3f;
  }

  return frameSamples * frameCount;
}

function readEbmlId(buf: Uint8Array, offset: number): { id: number; length: number } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 4 && (first & mask) === 0) {
    mask >>= 1;
    length++;
  }
  if (length > 4 || offset + length > buf.length) return null;
  let id = 0;
  for (let i = 0; i < length; i++) {
    id = id * 256 + buf[offset + i];
  }
  return { id, length };
}

function readEbmlVint(buf: Uint8Array, offset: number): { value: number; length: number; unknown: boolean } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length++;
  }
  if (length > 8 || offset + length > buf.length) return null;
  const firstDataBits = first & (mask - 1);
  let value = firstDataBits;
  let allOnes = firstDataBits === mask - 1;
  for (let i = 1; i < length; i++) {
    const byte = buf[offset + i];
    if (byte !== 0xff) allOnes = false;
    value = value * 256 + byte;
  }
  return { value, length, unknown: allOnes };
}

function readUintBE(buf: Uint8Array, start: number, end: number): number {
  let value = 0;
  for (let i = start; i < end; i++) {
    value = value * 256 + buf[i];
  }
  return value;
}

function decodeAscii(buf: Uint8Array, start: number, end: number): string {
  let out = "";
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(buf[i]);
  }
  return out;
}

// EBML / WebM element IDs
const ID_SEGMENT = 0x18538067;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_CODEC_ID = 0x86;
const ID_CODEC_PRIVATE = 0x63a2;
const ID_CLUSTER = 0x1f43b675;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;

const CONTAINER_IDS = new Set([ID_SEGMENT, ID_TRACKS, ID_TRACK_ENTRY, ID_CLUSTER, ID_BLOCK_GROUP]);

export interface DemuxedWebmOpus {
  opusHead: Uint8Array | null;
  packets: Uint8Array[];
}

function extractPacketsFromBlock(block: Uint8Array, targetTrackNumber: number | null): Uint8Array[] {
  const trackVint = readEbmlVint(block, 0);
  if (!trackVint) return [];
  if (targetTrackNumber !== null && trackVint.value !== targetTrackNumber) return [];

  const headerEnd = trackVint.length + 3; // track VINT + 2-byte relative timecode + 1-byte flags
  if (headerEnd >= block.length) return [];

  const flags = block[trackVint.length + 2];
  const lacing = (flags >> 1) & 0x03;

  if (lacing === 0) {
    return [block.subarray(headerEnd)];
  }

  // Handle Matroska laced blocks if a browser ever emits them
  if (headerEnd + 1 > block.length) return [];
  const frameCount = block[headerEnd] + 1;
  let pos = headerEnd + 1;

  if (lacing === 2) {
    // Fixed-size lacing
    const remaining = block.length - pos;
    if (remaining <= 0 || remaining % frameCount !== 0) return [];
    const frameSize = remaining / frameCount;
    const frames: Uint8Array[] = [];
    for (let i = 0; i < frameCount; i++) {
      frames.push(block.subarray(pos + i * frameSize, pos + (i + 1) * frameSize));
    }
    return frames;
  }

  const sizes: number[] = [];
  if (lacing === 1) {
    // Xiph lacing
    for (let i = 0; i < frameCount - 1; i++) {
      let size = 0;
      while (pos < block.length) {
        const b = block[pos++];
        size += b;
        if (b !== 255) break;
      }
      sizes.push(size);
    }
  } else if (lacing === 3) {
    // EBML lacing
    const first = readEbmlVint(block, pos);
    if (!first) return [];
    pos += first.length;
    let prev = first.value;
    sizes.push(prev);
    for (let i = 1; i < frameCount - 1; i++) {
      const deltaVint = readEbmlVint(block, pos);
      if (!deltaVint) return [];
      pos += deltaVint.length;
      const bias = Math.pow(2, 7 * deltaVint.length - 1) - 1;
      prev += deltaVint.value - bias;
      sizes.push(prev);
    }
  }

  const frames: Uint8Array[] = [];
  let cursor = pos;
  for (const size of sizes) {
    if (size < 0 || cursor + size > block.length) return [];
    frames.push(block.subarray(cursor, cursor + size));
    cursor += size;
  }
  if (cursor < block.length) {
    frames.push(block.subarray(cursor));
  }
  return frames;
}

/** Extract the OpusHead (CodecPrivate) and raw Opus frames from a WebM byte buffer. */
export function demuxWebmOpus(webmBytes: Uint8Array): DemuxedWebmOpus {
  let opusTrackNumber: number | null = null;
  let opusHead: Uint8Array | null = null;
  const rawBlocks: Uint8Array[] = [];

  // Track-entry parsing scratch state
  let currentTrackNumber: number | null = null;
  let currentCodecId: string | null = null;
  let currentCodecPrivate: Uint8Array | null = null;

  function commitTrackEntry() {
    if (currentCodecId === "A_OPUS") {
      opusTrackNumber = currentTrackNumber;
      if (currentCodecPrivate && currentCodecPrivate.length >= 19) {
        opusHead = currentCodecPrivate;
      }
    }
    currentTrackNumber = null;
    currentCodecId = null;
    currentCodecPrivate = null;
  }

  function scan(start: number, end: number) {
    let pos = start;
    while (pos < end) {
      const idRes = readEbmlId(webmBytes, pos);
      if (!idRes) break;
      const sizeRes = readEbmlVint(webmBytes, pos + idRes.length);
      if (!sizeRes) break;

      const dataStart = pos + idRes.length + sizeRes.length;
      const dataEnd = sizeRes.unknown ? end : Math.min(end, dataStart + sizeRes.value);

      if (CONTAINER_IDS.has(idRes.id)) {
        if (idRes.id === ID_TRACK_ENTRY) {
          currentTrackNumber = null;
          currentCodecId = null;
          currentCodecPrivate = null;
          scan(dataStart, dataEnd);
          commitTrackEntry();
        } else {
          scan(dataStart, dataEnd);
        }
        if (sizeRes.unknown) break;
      } else {
        if (idRes.id === ID_TRACK_NUMBER) {
          currentTrackNumber = readUintBE(webmBytes, dataStart, dataEnd);
        } else if (idRes.id === ID_CODEC_ID) {
          currentCodecId = decodeAscii(webmBytes, dataStart, dataEnd);
        } else if (idRes.id === ID_CODEC_PRIVATE) {
          currentCodecPrivate = webmBytes.subarray(dataStart, dataEnd);
        } else if (idRes.id === ID_SIMPLE_BLOCK || idRes.id === ID_BLOCK) {
          rawBlocks.push(webmBytes.subarray(dataStart, dataEnd));
        }
      }

      pos = dataEnd;
    }
  }

  scan(0, webmBytes.length);

  const packets: Uint8Array[] = [];
  for (const block of rawBlocks) {
    const extracted = extractPacketsFromBlock(block, opusTrackNumber);
    for (const pkt of extracted) {
      if (pkt.length > 0) packets.push(pkt);
    }
  }

  return { opusHead, packets };
}

function buildDefaultOpusHead(channels = 1, preSkip = 312, inputSampleRate = 48000): Uint8Array {
  const head = new Uint8Array(19);
  const magic = "OpusHead";
  for (let i = 0; i < 8; i++) head[i] = magic.charCodeAt(i);
  head[8] = 1; // version
  head[9] = channels;
  const view = new DataView(head.buffer);
  view.setUint16(10, preSkip, true);
  view.setUint32(12, inputSampleRate, true);
  view.setInt16(16, 0, true); // output gain
  head[18] = 0; // channel mapping family
  return head;
}

/** Build a clean RFC 7845 OpusTags packet with NO music metadata (no artist/title/album). */
function buildCleanVoiceOpusTags(vendor = "VoiceNote"): Uint8Array {
  const vendorBytes = new TextEncoder().encode(vendor);
  const tags = new Uint8Array(8 + 4 + vendorBytes.length + 4);
  const magic = "OpusTags";
  for (let i = 0; i < 8; i++) tags[i] = magic.charCodeAt(i);
  const view = new DataView(tags.buffer);
  view.setUint32(8, vendorBytes.length, true);
  tags.set(vendorBytes, 12);
  view.setUint32(12 + vendorBytes.length, 0, true); // 0 user comments -> recognized as voice, not music
  return tags;
}

function buildOggPage(options: {
  headerType: number;
  granulePosition: bigint;
  serialNumber: number;
  sequenceNumber: number;
  packets: Uint8Array[];
}): Uint8Array {
  const lacing: number[] = [];
  let payloadLength = 0;
  for (const packet of options.packets) {
    payloadLength += packet.length;
    let remaining = packet.length;
    while (remaining >= 255) {
      lacing.push(255);
      remaining -= 255;
    }
    lacing.push(remaining);
  }

  const page = new Uint8Array(27 + lacing.length + payloadLength);
  // Capture pattern "OggS"
  page[0] = 0x4f;
  page[1] = 0x67;
  page[2] = 0x67;
  page[3] = 0x53;
  page[4] = 0x00; // version
  page[5] = options.headerType;

  const view = new DataView(page.buffer);
  view.setBigUint64(6, options.granulePosition, true);
  view.setUint32(14, options.serialNumber >>> 0, true);
  view.setUint32(18, options.sequenceNumber >>> 0, true);
  view.setUint32(22, 0, true); // CRC placeholder
  page[26] = lacing.length;

  for (let i = 0; i < lacing.length; i++) {
    page[27 + i] = lacing[i];
  }

  let cursor = 27 + lacing.length;
  for (const packet of options.packets) {
    page.set(packet, cursor);
    cursor += packet.length;
  }

  const crc = oggCrc32(page);
  view.setUint32(22, crc, true);
  return page;
}

function hasOpusHeadMagic(buf: Uint8Array): boolean {
  if (buf.length < 19) return false;
  return (
    buf[0] === 0x4f && // O
    buf[1] === 0x70 && // p
    buf[2] === 0x75 && // u
    buf[3] === 0x73 && // s
    buf[4] === 0x48 && // H
    buf[5] === 0x65 && // e
    buf[6] === 0x61 && // a
    buf[7] === 0x64 // d
  );
}

/**
 * Mux raw Opus packets directly into an RFC 7845 Ogg Opus byte stream.
 * Used both by the WebM->Ogg remuxer and by the WebCodecs Opus voice editor.
 */
export function muxOpusPacketsToOgg(
  packets: readonly Uint8Array[],
  options?: {
    opusHead?: Uint8Array | null;
    channels?: number;
    preSkip?: number;
    inputSampleRate?: number;
    serialNumber?: number;
  }
): Uint8Array | null {
  if (packets.length === 0) return null;

  const serialNumber = options?.serialNumber ?? 0x564e4f54;
  const extractedHead = options?.opusHead;
  const opusHead =
    extractedHead && hasOpusHeadMagic(extractedHead)
      ? extractedHead
      : buildDefaultOpusHead(options?.channels ?? 1, options?.preSkip ?? 312, options?.inputSampleRate ?? 48000);
  const preSkip = new DataView(opusHead.buffer, opusHead.byteOffset, opusHead.byteLength).getUint16(10, true);
  const opusTags = buildCleanVoiceOpusTags("VoiceNote");

  const pages: Uint8Array[] = [];
  let seq = 0;

  // Page 0: OpusHead (BOS)
  pages.push(
    buildOggPage({
      headerType: 0x02,
      granulePosition: 0n,
      serialNumber,
      sequenceNumber: seq++,
      packets: [opusHead],
    })
  );

  // Page 1: OpusTags (no music tags)
  pages.push(
    buildOggPage({
      headerType: 0x00,
      granulePosition: 0n,
      serialNumber,
      sequenceNumber: seq++,
      packets: [opusTags],
    })
  );

  // Pages 2..N: Opus audio packets (pack up to 25 packets or <= 240 segments per page)
  const MAX_PACKETS_PER_PAGE = 25;
  const MAX_SEGMENTS_PER_PAGE = 240;

  let cumulativeSamples = BigInt(preSkip);
  let pagePackets: Uint8Array[] = [];
  let pageSegments = 0;

  const flushAudioPage = (isLast: boolean) => {
    if (pagePackets.length === 0) return;
    pages.push(
      buildOggPage({
        headerType: isLast ? 0x04 : 0x00,
        granulePosition: cumulativeSamples,
        serialNumber,
        sequenceNumber: seq++,
        packets: pagePackets,
      })
    );
    pagePackets = [];
    pageSegments = 0;
  };

  for (let i = 0; i < packets.length; i++) {
    const pkt = packets[i];
    const pktSegments = Math.floor(pkt.length / 255) + 1;
    if (pktSegments > 255) continue;

    if (
      pagePackets.length > 0 &&
      (pagePackets.length >= MAX_PACKETS_PER_PAGE || pageSegments + pktSegments > MAX_SEGMENTS_PER_PAGE)
    ) {
      flushAudioPage(false);
    }

    const duration = getOpusPacketDurationSamples(pkt);
    cumulativeSamples += BigInt(duration > 0 ? duration : 960);
    pagePackets.push(pkt);
    pageSegments += pktSegments;
  }

  flushAudioPage(true);

  let totalLength = 0;
  for (const page of pages) totalLength += page.length;
  const output = new Uint8Array(totalLength);
  let offset = 0;
  for (const page of pages) {
    output.set(page, offset);
    offset += page.length;
  }
  return output;
}

/**
 * Losslessly remux WebM Opus bytes into an RFC 7845 Ogg Opus byte stream.
 * Returns null if the input does not contain valid Opus packets.
 */
export function remuxWebmOpusBytesToOgg(webmBytes: Uint8Array, serialNumber = 0x564e4f54): Uint8Array | null {
  const { opusHead, packets } = demuxWebmOpus(webmBytes);
  return muxOpusPacketsToOgg(packets, { opusHead, serialNumber });
}

/**
 * Convert a recorded Blob to a social-media voice-note-optimized Ogg Opus Blob when possible.
 * - Already `audio/ogg`: returns as-is with clean `audio/ogg; codecs=opus` MIME.
 * - `audio/webm` (Opus): losslessly remuxes to RFC 7845 `.ogg` (`audio/ogg; codecs=opus`).
 * - Other formats (e.g. Safari `audio/mp4`): returns original Blob untouched.
 */
export async function optimizeRecordingForVoiceNote(blob: Blob): Promise<Blob> {
  const mime = (blob.type || "").toLowerCase();
  if (mime.includes("ogg")) {
    return blob.type === "audio/ogg; codecs=opus" ? blob : new Blob([blob], { type: "audio/ogg; codecs=opus" });
  }
  if (!mime.includes("webm")) {
    return blob;
  }
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const serial = (Math.floor(Math.random() * 0x7fffffff) + 1) >>> 0;
    const oggBytes = remuxWebmOpusBytesToOgg(bytes, serial);
    if (!oggBytes) return blob;
    const buffer = oggBytes.buffer.slice(oggBytes.byteOffset, oggBytes.byteOffset + oggBytes.byteLength) as ArrayBuffer;
    return new Blob([buffer], { type: "audio/ogg; codecs=opus" });
  } catch {
    return blob;
  }
}
