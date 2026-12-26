import { describe, expect, it } from "vitest";
import {
  detectPwaPlatform,
  getAppVersion,
  INSTALL_DISMISS_COOLDOWN_MS,
  INSTALL_DISMISS_KEY,
  recordInstallDismissed,
  wasInstallDismissedRecently,
} from "./pwa";

describe("PWA platform detection", () => {
  it("detects iPhone and iPad Safari (including desktop-mode iPadOS)", () => {
    expect(
      detectPwaPlatform(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
        5
      )
    ).toBe("ios-safari");

    expect(
      detectPwaPlatform(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
        5
      )
    ).toBe("ios-safari");
  });

  it("detects third-party browsers on iOS separately from Safari", () => {
    expect(
      detectPwaPlatform(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/125.0.0.0 Mobile/15E148 Safari/604.1",
        5
      )
    ).toBe("ios-other");
  });

  it("detects Chromium desktop/Android, macOS Safari, and Firefox", () => {
    expect(
      detectPwaPlatform(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        0
      )
    ).toBe("chromium");

    expect(
      detectPwaPlatform(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
        0
      )
    ).toBe("safari-macos");

    expect(
      detectPwaPlatform(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0",
        0
      )
    ).toBe("firefox");
  });
});

describe("PWA install dismiss cooldown & version", () => {
  it("records and respects the 7-day dismiss cooldown", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
    };

    const start = 1_700_000_000_000;
    expect(wasInstallDismissedRecently(start, storage)).toBe(false);

    recordInstallDismissed(start, storage);
    expect(map.get(INSTALL_DISMISS_KEY)).toBe(String(start));
    expect(wasInstallDismissedRecently(start + 60_000, storage)).toBe(true);
    expect(wasInstallDismissedRecently(start + INSTALL_DISMISS_COOLDOWN_MS + 1, storage)).toBe(false);
  });

  it("returns a non-empty app version string", () => {
    expect(getAppVersion().length).toBeGreaterThan(0);
  });
});
