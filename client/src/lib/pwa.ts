import { useCallback, useEffect, useMemo, useRef, useState } from "react";

declare const __APP_VERSION__: string | undefined;

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: string[];
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export type PwaPlatform =
  | "ios-safari"
  | "ios-other"
  | "safari-macos"
  | "chromium"
  | "firefox"
  | "other";

export type UpdateCheckOutcome = "update-found" | "up-to-date" | "unsupported" | "error";

export const INSTALL_DISMISS_KEY = "voicenote:pwa-install-dismissed-at";
export const INSTALL_DISMISS_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes

export function getAppVersion(): string {
  try {
    if (typeof __APP_VERSION__ === "string" && __APP_VERSION__.trim()) {
      return __APP_VERSION__.trim();
    }
  } catch {
    // Fallback in test environments without Vite define
  }
  return "1.0.0";
}

export function detectPwaPlatform(userAgent?: string, maxTouchPoints?: number): PwaPlatform {
  const ua =
    userAgent ??
    (typeof navigator !== "undefined" ? navigator.userAgent : "");
  const touchPoints =
    maxTouchPoints ??
    (typeof navigator !== "undefined" ? navigator.maxTouchPoints || 0 : 0);

  const isIosDevice =
    /iPad|iPhone|iPod/i.test(ua) ||
    (/Macintosh/i.test(ua) && touchPoints > 1);

  if (isIosDevice) {
    const isThirdPartyIosBrowser = /CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
    const isSafariEngine = /Safari/i.test(ua) && !isThirdPartyIosBrowser;
    return isSafariEngine ? "ios-safari" : "ios-other";
  }

  if (/Firefox|FxiOS/i.test(ua)) {
    return "firefox";
  }

  if (/Chrome|Chromium|Edg|OPR|Brave|SamsungBrowser/i.test(ua)) {
    return "chromium";
  }

  if (/Safari/i.test(ua) && /Macintosh/i.test(ua)) {
    return "safari-macos";
  }

  return "other";
}

export function isStandaloneDisplayMode(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const navStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
    const displayStandalone = window.matchMedia?.("(display-mode: standalone)")?.matches ?? false;
    const displayWco = window.matchMedia?.("(display-mode: window-controls-overlay)")?.matches ?? false;
    return navStandalone || displayStandalone || displayWco;
  } catch {
    return false;
  }
}

export function wasInstallDismissedRecently(now = Date.now(), storage?: Pick<Storage, "getItem">): boolean {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    const raw = store?.getItem(INSTALL_DISMISS_KEY);
    if (!raw) return false;
    const dismissedAt = Number(raw);
    if (!Number.isFinite(dismissedAt) || dismissedAt <= 0) return false;
    return now - dismissedAt < INSTALL_DISMISS_COOLDOWN_MS;
  } catch {
    return false;
  }
}

export function recordInstallDismissed(now = Date.now(), storage?: Pick<Storage, "setItem">): void {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    store?.setItem(INSTALL_DISMISS_KEY, String(now));
  } catch {
    // Ignore storage errors in private browsing
  }
}

export function queryWorkerVersion(worker: ServiceWorker | null, timeoutMs = 1500): Promise<string | null> {
  if (!worker || typeof MessageChannel === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => resolve(null), timeoutMs);
    channel.port1.onmessage = (event: MessageEvent) => {
      window.clearTimeout(timer);
      const version = typeof event.data?.version === "string" ? event.data.version : null;
      resolve(version);
    };
    try {
      worker.postMessage({ type: "GET_VERSION" }, [channel.port2]);
    } catch {
      window.clearTimeout(timer);
      resolve(null);
    }
  });
}

export interface PwaLifecycleState {
  appVersion: string;
  platform: PwaPlatform;
  isInstalled: boolean;
  canPromptInstall: boolean;
  installModalOpen: boolean;
  installing: boolean;
  updateAvailable: boolean;
  updateModalOpen: boolean;
  updating: boolean;
  checkingUpdate: boolean;
  incomingVersion: string | null;
  swSupported: boolean;
  openInstallModal: () => void;
  closeInstallModal: (rememberDismiss?: boolean) => void;
  triggerNativeInstall: () => Promise<"accepted" | "dismissed" | "unavailable">;
  openUpdateModal: () => void;
  closeUpdateModal: () => void;
  applyUpdate: () => void;
  checkForUpdate: () => Promise<UpdateCheckOutcome>;
}

export function usePwaLifecycle(options?: {
  isRecordingActive?: boolean;
  onInstalled?: () => void;
}): PwaLifecycleState {
  const isRecordingActive = options?.isRecordingActive ?? false;
  const onInstalledRef = useRef(options?.onInstalled);
  onInstalledRef.current = options?.onInstalled;

  const appVersion = useMemo(() => getAppVersion(), []);
  const platform = useMemo(() => detectPwaPlatform(), []);
  const swSupported = typeof navigator !== "undefined" && "serviceWorker" in navigator;

  const [isInstalled, setIsInstalled] = useState<boolean>(() => isStandaloneDisplayMode());
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installModalOpen, setInstallModalOpen] = useState(false);
  const [installing, setInstalling] = useState(false);

  const [waitingWorker, setWaitingWorker] = useState<ServiceWorker | null>(null);
  const [incomingVersion, setIncomingVersion] = useState<string | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);
  const isRecordingRef = useRef(isRecordingActive);
  isRecordingRef.current = isRecordingActive;
  const userRequestedReloadRef = useRef(false);
  const hasAutoPromptedUpdateRef = useRef(false);
  const pendingUpdateAutoOpenRef = useRef(false);

  const handleWaitingWorker = useCallback((worker: ServiceWorker) => {
    setWaitingWorker(worker);
    void queryWorkerVersion(worker).then((ver) => {
      if (ver) setIncomingVersion(ver);
    });

    if (!hasAutoPromptedUpdateRef.current) {
      hasAutoPromptedUpdateRef.current = true;
      if (isRecordingRef.current) {
        // Never pop a modal over an active recording; wait until recording stops
        pendingUpdateAutoOpenRef.current = true;
      } else {
        setUpdateModalOpen(true);
      }
    }
  }, []);

  // Once recording finishes, show a deferred update modal if one arrived mid-recording
  useEffect(() => {
    if (!isRecordingActive && pendingUpdateAutoOpenRef.current && waitingWorker) {
      pendingUpdateAutoOpenRef.current = false;
      setUpdateModalOpen(true);
    }
  }, [isRecordingActive, waitingWorker]);

  // Listen for browser install events and standalone display-mode changes
  useEffect(() => {
    if (typeof window === "undefined") return;

    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setDeferredPrompt(event as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
      setInstallModalOpen(false);
      setInstalling(false);
      onInstalledRef.current?.();
    };

    const mediaQuery = window.matchMedia?.("(display-mode: standalone)");
    const handleDisplayChange = () => {
      if (isStandaloneDisplayMode()) {
        setIsInstalled(true);
        setDeferredPrompt(null);
      }
    };

    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    window.addEventListener("appinstalled", handleAppInstalled);
    mediaQuery?.addEventListener?.("change", handleDisplayChange);

    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
      window.removeEventListener("appinstalled", handleAppInstalled);
      mediaQuery?.removeEventListener?.("change", handleDisplayChange);
    };
  }, []);

  // Register and observe the Service Worker in production builds
  useEffect(() => {
    if (!swSupported || !import.meta.env.PROD) return;
    let active = true;
    let updateInterval: number | null = null;
    let currentReg: ServiceWorkerRegistration | null = null;

    const watchInstalling = (worker: ServiceWorker) => {
      worker.addEventListener("statechange", () => {
        if (!active) return;
        if (worker.state === "installed" && navigator.serviceWorker.controller) {
          handleWaitingWorker(worker);
        }
      });
    };

    const onUpdateFound = () => {
      const next = currentReg?.installing;
      if (next) watchInstalling(next);
    };

    const onControllerChange = () => {
      if (userRequestedReloadRef.current) {
        userRequestedReloadRef.current = false;
        window.location.reload();
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible" && currentReg) {
        void currentReg.update().catch(() => undefined);
      }
    };

    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
    document.addEventListener("visibilitychange", onVisibilityChange);

    const register = () => {
      const base = (import.meta.env.BASE_URL || "/").endsWith("/")
        ? import.meta.env.BASE_URL || "/"
        : `${import.meta.env.BASE_URL}/`;

      void navigator.serviceWorker
        .register(`${base}sw.js`, { updateViaCache: "none" })
        .then((reg) => {
          if (!active) return;
          currentReg = reg;
          registrationRef.current = reg;

          if (reg.waiting && navigator.serviceWorker.controller) {
            handleWaitingWorker(reg.waiting);
          } else if (reg.installing) {
            watchInstalling(reg.installing);
          }

          reg.addEventListener("updatefound", onUpdateFound);

          updateInterval = window.setInterval(() => {
            void reg.update().catch(() => undefined);
          }, UPDATE_CHECK_INTERVAL_MS);
        })
        .catch(() => undefined);
    };

    if (document.readyState === "complete") {
      register();
    } else {
      window.addEventListener("load", register, { once: true });
    }

    return () => {
      active = false;
      window.removeEventListener("load", register);
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (currentReg) currentReg.removeEventListener("updatefound", onUpdateFound);
      if (updateInterval !== null) window.clearInterval(updateInterval);
    };
  }, [swSupported, handleWaitingWorker]);

  const openInstallModal = useCallback(() => {
    setInstallModalOpen(true);
  }, []);

  const closeInstallModal = useCallback((rememberDismiss = true) => {
    if (rememberDismiss) recordInstallDismissed();
    setInstallModalOpen(false);
  }, []);

  const triggerNativeInstall = useCallback(async (): Promise<"accepted" | "dismissed" | "unavailable"> => {
    if (!deferredPrompt) return "unavailable";
    setInstalling(true);
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice.outcome === "accepted") {
        setDeferredPrompt(null);
        setInstallModalOpen(false);
        return "accepted";
      }
      recordInstallDismissed();
      return "dismissed";
    } catch {
      return "dismissed";
    } finally {
      setInstalling(false);
    }
  }, [deferredPrompt]);

  const openUpdateModal = useCallback(() => {
    setUpdateModalOpen(true);
  }, []);

  const closeUpdateModal = useCallback(() => {
    setUpdateModalOpen(false);
  }, []);

  const applyUpdate = useCallback(() => {
    if (!waitingWorker || isRecordingRef.current) return;
    setUpdating(true);
    userRequestedReloadRef.current = true;
    try {
      waitingWorker.postMessage({ type: "SKIP_WAITING" });
    } catch {
      userRequestedReloadRef.current = false;
      setUpdating(false);
    }
  }, [waitingWorker]);

  const checkForUpdate = useCallback(async (): Promise<UpdateCheckOutcome> => {
    if (!swSupported) return "unsupported";
    if (waitingWorker) {
      setUpdateModalOpen(true);
      return "update-found";
    }
    const reg =
      registrationRef.current ??
      (await navigator.serviceWorker.getRegistration().catch(() => undefined)) ??
      null;
    if (!reg) {
      return import.meta.env.PROD ? "up-to-date" : "unsupported";
    }
    registrationRef.current = reg;
    setCheckingUpdate(true);
    try {
      await reg.update();
      if (reg.waiting && navigator.serviceWorker.controller) {
        handleWaitingWorker(reg.waiting);
        setUpdateModalOpen(true);
        return "update-found";
      }
      if (reg.installing) {
        const installingWorker = reg.installing;
        const found = await new Promise<boolean>((resolve) => {
          const timeout = window.setTimeout(() => resolve(false), 6000);
          installingWorker.addEventListener("statechange", () => {
            if (installingWorker.state === "installed") {
              window.clearTimeout(timeout);
              resolve(Boolean(navigator.serviceWorker.controller));
            } else if (installingWorker.state === "redundant") {
              window.clearTimeout(timeout);
              resolve(false);
            }
          });
        });
        if (found) {
          handleWaitingWorker(installingWorker);
          setUpdateModalOpen(true);
          return "update-found";
        }
      }
      return "up-to-date";
    } catch {
      return "error";
    } finally {
      setCheckingUpdate(false);
    }
  }, [swSupported, waitingWorker, handleWaitingWorker]);

  return {
    appVersion,
    platform,
    isInstalled,
    canPromptInstall: deferredPrompt !== null,
    installModalOpen,
    installing,
    updateAvailable: waitingWorker !== null,
    updateModalOpen,
    updating,
    checkingUpdate,
    incomingVersion,
    swSupported,
    openInstallModal,
    closeInstallModal,
    triggerNativeInstall,
    openUpdateModal,
    closeUpdateModal,
    applyUpdate,
    checkForUpdate,
  };
}
