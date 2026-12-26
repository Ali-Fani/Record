export type FolderPermissionState = "granted" | "prompt" | "denied";

export interface DirectoryHandleLike {
  readonly name: string;
  queryPermission?: (descriptor?: { mode?: "read" | "readwrite" }) => Promise<FolderPermissionState>;
  requestPermission?: (descriptor?: { mode?: "read" | "readwrite" }) => Promise<FolderPermissionState>;
  getFileHandle: (name: string, options?: { create?: boolean }) => Promise<FileHandleLike>;
}

export interface FileHandleLike {
  createWritable: () => Promise<WritableFileStreamLike>;
}

export interface WritableFileStreamLike {
  write: (data: Blob) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
}

export interface FolderPreferences {
  autoSave: boolean;
}

const FOLDER_DB_NAME = "voicenote-folder";
const FOLDER_STORE = "handles";
const FOLDER_KEY = "recordings-dir";
const FOLDER_PREFS_KEY = "voicenote:folder-prefs:v1";

/** Check whether the browser supports the File System Access directory picker API. */
export function isLocalFolderSupported(
  env: { showDirectoryPicker?: unknown } | undefined = typeof window !== "undefined"
    ? (window as unknown as { showDirectoryPicker?: unknown })
    : undefined
): boolean {
  return Boolean(env && typeof env.showDirectoryPicker === "function");
}

/** Load persisted auto-save preference safely. */
export function loadFolderPreferences(storage?: Pick<Storage, "getItem"> | null): FolderPreferences {
  try {
    const store = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    const raw = store?.getItem(FOLDER_PREFS_KEY);
    if (!raw) return { autoSave: true };
    const parsed = JSON.parse(raw) as Partial<FolderPreferences>;
    return { autoSave: typeof parsed.autoSave === "boolean" ? parsed.autoSave : true };
  } catch {
    return { autoSave: true };
  }
}

/** Persist folder auto-save preference safely. */
export function saveFolderPreferences(prefs: FolderPreferences, storage?: Pick<Storage, "setItem"> | null): void {
  try {
    const store = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    store?.setItem(FOLDER_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors in private browsing
  }
}

function openFolderDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(FOLDER_DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(FOLDER_STORE)) {
        request.result.createObjectStore(FOLDER_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Retrieve the previously chosen directory handle from IndexedDB, if any. */
export async function getSavedDirectoryHandle(): Promise<DirectoryHandleLike | null> {
  try {
    const db = await openFolderDb();
    return await new Promise<DirectoryHandleLike | null>((resolve, reject) => {
      const request = db.transaction(FOLDER_STORE).objectStore(FOLDER_STORE).get(FOLDER_KEY);
      request.onsuccess = () => resolve((request.result as DirectoryHandleLike | undefined) ?? null);
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

/** Persist a directory handle in IndexedDB so it survives reloads. */
export async function saveDirectoryHandle(handle: DirectoryHandleLike): Promise<void> {
  try {
    const db = await openFolderDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(FOLDER_STORE, "readwrite");
      tx.objectStore(FOLDER_STORE).put(handle, FOLDER_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Keep handle usable for current session even if IndexedDB is blocked
  }
}

/** Remove any stored directory handle from IndexedDB. */
export async function clearSavedDirectoryHandle(): Promise<void> {
  try {
    const db = await openFolderDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(FOLDER_STORE, "readwrite");
      tx.objectStore(FOLDER_STORE).delete(FOLDER_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore cleanup failure
  }
}

/** Query current readwrite permission state on a directory handle without prompting. */
export async function queryFolderPermission(handle: DirectoryHandleLike): Promise<FolderPermissionState> {
  if (typeof handle.queryPermission !== "function") return "granted";
  try {
    return await handle.queryPermission({ mode: "readwrite" });
  } catch {
    return "denied";
  }
}

/** Request readwrite permission on a directory handle (must be called inside a user gesture). */
export async function requestFolderPermission(handle: DirectoryHandleLike): Promise<FolderPermissionState> {
  const current = await queryFolderPermission(handle);
  if (current === "granted") return "granted";
  if (typeof handle.requestPermission !== "function") return current;
  try {
    return await handle.requestPermission({ mode: "readwrite" });
  } catch {
    return "denied";
  }
}

/** Prompt the user to choose a local folder for saving recordings. Returns null if canceled. */
export async function pickLocalFolder(): Promise<DirectoryHandleLike | null> {
  const picker = (
    window as unknown as {
      showDirectoryPicker?: (opts?: {
        id?: string;
        mode?: "read" | "readwrite";
        startIn?: string;
      }) => Promise<DirectoryHandleLike>;
    }
  ).showDirectoryPicker;
  if (typeof picker !== "function") {
    throw new Error("Local folder access is not supported in this browser");
  }
  try {
    let handle: DirectoryHandleLike;
    try {
      handle = await picker({ id: "voicenote-recordings", mode: "readwrite", startIn: "music" });
    } catch (error) {
      if ((error as DOMException)?.name === "AbortError") return null;
      handle = await picker({ mode: "readwrite" });
    }
    await saveDirectoryHandle(handle);
    return handle;
  } catch (error) {
    if ((error as DOMException)?.name === "AbortError") return null;
    throw error;
  }
}

/** Build a filesystem-safe, sortable base filename and extension for a recording clip. */
export function buildSafeRecordingFileName(clip: { title: string; createdAt: number; mime: string }): {
  stem: string;
  extension: string;
} {
  const date = new Date(clip.createdAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
  const cleanTitle = clip.title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 48);
  const stem = cleanTitle ? `${cleanTitle}_${stamp}` : `voicenote_${stamp}`;
  const extension = clip.mime.includes("mp4")
    ? "m4a"
    : clip.mime.includes("ogg")
      ? "ogg"
      : clip.mime.includes("wav")
        ? "wav"
        : "webm";
  return { stem, extension };
}

async function fileExists(dirHandle: DirectoryHandleLike, fileName: string): Promise<boolean> {
  try {
    await dirHandle.getFileHandle(fileName, { create: false });
    return true;
  } catch {
    return false;
  }
}

/**
 * Write a recording blob directly into the selected local folder without overwriting existing files.
 * Returns the final filename written inside the folder.
 */
export async function writeClipToFolder(
  dirHandle: DirectoryHandleLike,
  clip: { title: string; createdAt: number; mime: string; blob: Blob }
): Promise<string> {
  const { stem, extension } = buildSafeRecordingFileName(clip);
  let fileName = `${stem}.${extension}`;
  let suffix = 2;
  while (await fileExists(dirHandle, fileName)) {
    fileName = `${stem}-${suffix}.${extension}`;
    suffix++;
    if (suffix > 99) {
      fileName = `${stem}-${Date.now()}.${extension}`;
      break;
    }
  }

  const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(clip.blob);
    await writable.close();
    return fileName;
  } catch (error) {
    try {
      await writable.abort?.();
    } catch {
      // Ignore abort errors
    }
    throw error;
  }
}
