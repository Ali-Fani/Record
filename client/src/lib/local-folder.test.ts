import { describe, expect, it, vi } from "vitest";
import {
  buildSafeRecordingFileName,
  isLocalFolderSupported,
  loadFolderPreferences,
  queryFolderPermission,
  requestFolderPermission,
  saveFolderPreferences,
  writeClipToFolder,
  type DirectoryHandleLike,
} from "./local-folder";

describe("isLocalFolderSupported", () => {
  it("returns true only when showDirectoryPicker is a function", () => {
    expect(isLocalFolderSupported({ showDirectoryPicker: () => Promise.resolve() })).toBe(true);
    expect(isLocalFolderSupported({})).toBe(false);
    expect(isLocalFolderSupported(undefined)).toBe(false);
  });
});

describe("folder preferences", () => {
  it("defaults autoSave to true and persists updates", () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => {
        data.set(k, v);
      },
    };
    expect(loadFolderPreferences(storage)).toEqual({ autoSave: true });
    saveFolderPreferences({ autoSave: false }, storage);
    expect(loadFolderPreferences(storage)).toEqual({ autoSave: false });
  });
});

describe("buildSafeRecordingFileName", () => {
  it("strips illegal filesystem characters and picks the right extension", () => {
    const ts = new Date(2026, 11, 26, 20, 5, 9).getTime();
    expect(
      buildSafeRecordingFileName({ title: 'یادداشت: "مهم" / ۱', createdAt: ts, mime: "audio/webm;codecs=opus" })
    ).toEqual({
      stem: "یادداشت-مهم-۱_2026-12-26_20-05-09",
      extension: "webm",
    });

    expect(buildSafeRecordingFileName({ title: "clip", createdAt: ts, mime: "audio/mp4" }).extension).toBe("m4a");
    expect(buildSafeRecordingFileName({ title: "clip", createdAt: ts, mime: "audio/ogg;codecs=opus" }).extension).toBe("ogg");
  });
});

describe("writeClipToFolder", () => {
  it("writes the blob and avoids overwriting existing filenames by appending a numeric suffix", async () => {
    const written = new Map<string, Blob>();
    const existing = new Set<string>(["یادداشت_2026-12-26_20-05-09.webm"]);

    const dirHandle: DirectoryHandleLike = {
      name: "Recordings",
      getFileHandle: vi.fn(async (name: string, options?: { create?: boolean }) => {
        if (!options?.create) {
          if (existing.has(name)) return { createWritable: vi.fn() };
          throw new DOMException("Not found", "NotFoundError");
        }
        return {
          createWritable: async () => ({
            write: async (blob: Blob) => {
              written.set(name, blob);
            },
            close: async () => undefined,
          }),
        };
      }),
    };

    const blob = new Blob(["audio-bytes"], { type: "audio/webm" });
    const ts = new Date(2026, 11, 26, 20, 5, 9).getTime();
    const savedName = await writeClipToFolder(dirHandle, {
      title: "یادداشت",
      createdAt: ts,
      mime: "audio/webm",
      blob,
    });

    expect(savedName).toBe("یادداشت_2026-12-26_20-05-09-2.webm");
    expect(written.get(savedName)).toBe(blob);
  });

  it("aborts writable stream if write throws", async () => {
    const abort = vi.fn().mockResolvedValue(undefined);
    const dirHandle: DirectoryHandleLike = {
      name: "Recordings",
      getFileHandle: vi.fn(async (_name: string, options?: { create?: boolean }) => {
        if (!options?.create) throw new DOMException("Not found", "NotFoundError");
        return {
          createWritable: async () => ({
            write: async () => {
              throw new Error("disk full");
            },
            close: async () => undefined,
            abort,
          }),
        };
      }),
    };

    const blob = new Blob(["audio-bytes"], { type: "audio/webm" });
    await expect(
      writeClipToFolder(dirHandle, { title: "test", createdAt: Date.now(), mime: "audio/webm", blob })
    ).rejects.toThrow("disk full");
    expect(abort).toHaveBeenCalledTimes(1);
  });
});

describe("folder permissions", () => {
  it("queries and requests readwrite permission cleanly", async () => {
    const queryPermission = vi.fn().mockResolvedValue("prompt");
    const requestPermission = vi.fn().mockResolvedValue("granted");
    const handle: DirectoryHandleLike = {
      name: "MyNotes",
      queryPermission,
      requestPermission,
      getFileHandle: vi.fn(),
    };

    expect(await queryFolderPermission(handle)).toBe("prompt");
    expect(await requestFolderPermission(handle)).toBe("granted");
    expect(requestPermission).toHaveBeenCalledWith({ mode: "readwrite" });
  });
});
