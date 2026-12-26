/**
 * Persistent Client-Only AI Model Cache (Cache Storage API + Storage Persistence).
 *
 * Models are downloaded ONLY when the user opts in, stored permanently on the user's
 * device in Cache Storage under stable keys so they never need to be re-downloaded
 * (and work offline), and can be removed at any time to reclaim storage.
 */

export type ClientModelId = "silero-vad" | "campplus-sv" | "deepfilternet3";

export interface ClientModelSpec {
  id: ClientModelId;
  title: string;
  subtitle: string;
  approxSizeMb: number;
  urls: () => string[];
  contentType: string;
  requiresOrtRuntime?: boolean;
}

export interface ClientModelStatus {
  id: ClientModelId;
  cached: boolean;
  sizeBytes: number | null;
}

export interface DownloadProgress {
  loaded: number;
  total: number;
  percent: number;
}

export const AI_MODEL_CACHE_NAME = "voicenote-ai-models-v1";

function getBaseUrl(): string {
  const raw = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL || "/";
  return raw.endsWith("/") ? raw : `${raw}/`;
}

export function getOrtWasmBasePath(): string {
  return `${getBaseUrl()}ort/`;
}

export function getDeepFilterCoreJsUrl(): string {
  return `${getBaseUrl()}deepfilternet/denoise_voice_core.js`;
}

export const CLIENT_MODEL_SPECS: Record<ClientModelId, ClientModelSpec> = {
  "silero-vad": {
    id: "silero-vad",
    title: "تشخیص هوشمند گفتار (Silero VAD)",
    subtitle: "تشخیص دقیق گفتار انسان و حذف صداهای غیرگفتاری مثل تق‌تق، ظرف و همهمه",
    approxSizeMb: 2.2,
    urls: () => [
      "https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.30/dist/silero_vad_v5.onnx",
      "https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx",
    ],
    contentType: "application/octet-stream",
    requiresOrtRuntime: true,
  },
  "campplus-sv": {
    id: "campplus-sv",
    title: "تشخیص صدای خودتان (CAM++ Voiceprint)",
    subtitle: "مقایسهٔ بخش‌های گفتار با نمونهٔ صدای شما و حذف صدای دیگران",
    approxSizeMb: 8.2,
    urls: () => [
      "https://huggingface.co/Luigi/campplus-zh-en-onnx/resolve/main/campplus_zh_en_int8.onnx",
      "https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx",
    ],
    contentType: "application/octet-stream",
    requiresOrtRuntime: true,
  },
  deepfilternet3: {
    id: "deepfilternet3",
    title: "حذف نویز استودیویی (DeepFilterNet3)",
    subtitle: "مدل ۴۸ کیلوهرتزی برای حذف نویز زنده و پاکسازی عمیق پس از ضبط",
    approxSizeMb: 18.2,
    urls: () => [`${getBaseUrl()}deepfilternet/denoise_voice_core_bg.wasm`],
    contentType: "application/wasm",
    requiresOrtRuntime: false,
  },
};

function cacheKeyFor(id: ClientModelId): string {
  return `https://voicenote.local/models/${id}`;
}

export function isModelCacheSupported(): boolean {
  return typeof window !== "undefined" && typeof window.caches !== "undefined";
}

/** Ask the browser to persist storage so cached AI models are never silently evicted. */
export async function ensurePersistentStorage(): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.storage?.persist) {
      return await navigator.storage.persist();
    }
  } catch {
    // Ignore permission errors in restricted contexts
  }
  return false;
}

/** Check whether a model is already cached permanently on this device. */
export async function getModelStatus(id: ClientModelId): Promise<ClientModelStatus> {
  if (!isModelCacheSupported()) {
    return { id, cached: false, sizeBytes: null };
  }
  try {
    const cache = await window.caches.open(AI_MODEL_CACHE_NAME);
    const match = await cache.match(cacheKeyFor(id));
    if (!match) return { id, cached: false, sizeBytes: null };
    const headerLen = Number(match.headers.get("Content-Length") || "0");
    if (headerLen > 0) return { id, cached: true, sizeBytes: headerLen };
    const blob = await match.clone().blob();
    return { id, cached: blob.size > 0, sizeBytes: blob.size || null };
  } catch {
    return { id, cached: false, sizeBytes: null };
  }
}

/** Check cache statuses for all optional client AI models. */
export async function getAllModelStatuses(): Promise<Record<ClientModelId, ClientModelStatus>> {
  const [vad, sv, df] = await Promise.all([
    getModelStatus("silero-vad"),
    getModelStatus("campplus-sv"),
    getModelStatus("deepfilternet3"),
  ]);
  return {
    "silero-vad": vad,
    "campplus-sv": sv,
    deepfilternet3: df,
  };
}

/** Read a previously downloaded model straight from local Cache Storage (0 network). */
export async function loadCachedModel(id: ClientModelId): Promise<ArrayBuffer | null> {
  if (!isModelCacheSupported()) return null;
  try {
    const cache = await window.caches.open(AI_MODEL_CACHE_NAME);
    const match = await cache.match(cacheKeyFor(id));
    if (!match) return null;
    const buffer = await match.arrayBuffer();
    return buffer.byteLength > 0 ? buffer : null;
  } catch {
    return null;
  }
}

/** Delete a cached model from local storage to free space. */
export async function deleteCachedModel(id: ClientModelId): Promise<void> {
  if (!isModelCacheSupported()) return;
  try {
    const cache = await window.caches.open(AI_MODEL_CACHE_NAME);
    await cache.delete(cacheKeyFor(id));
  } catch {
    // Ignore
  }
}

const FETCH_STALL_TIMEOUT_MS = 25_000;

async function fetchWithProgress(
  url: string,
  expectedBytes: number,
  onProgress?: (progress: DownloadProgress) => void
): Promise<Uint8Array> {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const resetStallTimer = () => {
    if (timeoutId !== null) clearTimeout(timeoutId);
    if (controller) {
      timeoutId = setTimeout(() => controller.abort(), FETCH_STALL_TIMEOUT_MS);
    }
  };

  resetStallTimer();
  try {
    const isCrossOrigin = /^https?:\/\//i.test(url) &&
      (typeof window === "undefined" || !url.startsWith(window.location.origin));
    const response = await fetch(url, {
      mode: isCrossOrigin ? "cors" : "same-origin",
      credentials: isCrossOrigin ? "omit" : "same-origin",
      signal: controller?.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} while downloading ${url}`);
    }
    const contentLength = Number(response.headers?.get?.("Content-Length") || "0");
    const total = contentLength > 0 ? contentLength : expectedBytes;

    if (!response.body) {
      resetStallTimer();
      const buf = new Uint8Array(await response.arrayBuffer());
      onProgress?.({ loaded: buf.byteLength, total: buf.byteLength, percent: 100 });
      return buf;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;

    while (true) {
      resetStallTimer();
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        loaded += value.byteLength;
        const denom = Math.max(total, loaded, 1);
        onProgress?.({ loaded, total: denom, percent: Math.min(99, Math.round((loaded / denom) * 100)) });
      }
    }

    const combined = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    onProgress?.({ loaded, total: loaded, percent: 100 });
    return combined;
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

/** Also cache the same-origin ONNX Runtime WASM files in Cache Storage so ONNX models work offline. */
async function warmOrtRuntimeInCache(): Promise<void> {
  if (!isModelCacheSupported()) return;
  const ortBase = getOrtWasmBasePath();
  const urls = [`${ortBase}ort-wasm-simd-threaded.mjs`, `${ortBase}ort-wasm-simd-threaded.wasm`];
  try {
    const cache = await window.caches.open(AI_MODEL_CACHE_NAME);
    await Promise.all(
      urls.map(async (url) => {
        const existing = await cache.match(url);
        if (existing) return;
        const res = await fetch(url);
        if (res.ok) await cache.put(url, res);
      })
    );
  } catch {
    // Non-fatal: SW or online fetch can still serve it
  }
}

/**
 * Download an optional client AI model once and save it permanently in browser Cache Storage.
 * If already cached locally, returns immediately with zero network requests.
 */
export async function downloadModelToCache(
  id: ClientModelId,
  onProgress?: (progress: DownloadProgress) => void
): Promise<ArrayBuffer> {
  const existing = await loadCachedModel(id);
  if (existing) {
    onProgress?.({ loaded: existing.byteLength, total: existing.byteLength, percent: 100 });
    return existing;
  }

  const spec = CLIENT_MODEL_SPECS[id];
  const expectedBytes = Math.round(spec.approxSizeMb * 1024 * 1024);
  const candidateUrls = spec.urls();

  let bytes: Uint8Array | null = null;
  let lastError: unknown = null;

  for (const url of candidateUrls) {
    try {
      const downloaded = await fetchWithProgress(url, expectedBytes, onProgress);
      // Basic sanity check: ONNX/WASM models are always > 50 KB and never start with '<' (HTML)
      if (downloaded.byteLength < 50_000 || downloaded[0] === 0x3c) {
        throw new Error("Downloaded payload is not a valid model binary");
      }
      bytes = downloaded;
      break;
    } catch (err) {
      lastError = err;
    }
  }

  if (!bytes) {
    throw lastError instanceof Error ? lastError : new Error("Failed to download AI model");
  }

  await ensurePersistentStorage();

  if (isModelCacheSupported()) {
    try {
      const cache = await window.caches.open(AI_MODEL_CACHE_NAME);
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      await cache.put(
        cacheKeyFor(id),
        new Response(buffer, {
          headers: {
            "Content-Type": spec.contentType,
            "Content-Length": String(bytes.byteLength),
          },
        })
      );
    } catch {
      // If quota exceeded, still return the downloaded bytes for current session
    }
  }

  if (spec.requiresOrtRuntime) {
    void warmOrtRuntimeInCache();
  }

  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
