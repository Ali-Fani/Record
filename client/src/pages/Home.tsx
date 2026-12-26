import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AudioLines, Check, CircleHelp, Copy, Download, FileAudio2, FolderCheck, FolderOpen, FolderSync, FolderX,
  Headphones, Loader2, Mic, Moon, Pause, Play, RefreshCw, Scissors, Share2, ShieldCheck, Smartphone, Sparkles, Square, Sun, Waves,
  Settings2, Trash2, Upload, X,
} from "lucide-react";
import { toast } from "sonner";
import LocalAiModelsCard from "@/components/LocalAiModelsCard";
import { PwaInstallModal, PwaUpdateModal } from "@/components/PwaModals";
import VoiceEditorModal, { type EditedClipResult } from "@/components/VoiceEditorModal";
import { useTheme } from "@/contexts/ThemeContext";
import { appendLevelSample, calculateRms, HISTOGRAM_SAMPLE_COUNT, HISTOGRAM_SAMPLE_INTERVAL_MS } from "@/lib/audio-levels";
import {
  createRecordingAudioPipeline,
  getMicrophoneConstraints,
  isNeuralDenoiseSupported,
  loadAudioFilterPreferences,
  preloadNoiseEngineAssets,
  saveAudioFilterPreferences,
  type DeepFilterStrength,
  type NoiseEngine,
  type RecordingAudioPipeline,
  type VoiceGateMode,
} from "@/lib/audio-pipeline";
import {
  clearSavedDirectoryHandle,
  getSavedDirectoryHandle,
  isLocalFolderSupported,
  loadFolderPreferences,
  pickLocalFolder,
  queryFolderPermission,
  requestFolderPermission,
  saveFolderPreferences,
  writeClipToFolder,
  type DirectoryHandleLike,
  type FolderPermissionState,
} from "@/lib/local-folder";
import { optimizeRecordingForVoiceNote } from "@/lib/ogg-opus-remux";
import { usePwaLifecycle } from "@/lib/pwa";

type Clip = { id: string; title: string; createdAt: number; duration: number; mime: string; blob: Blob; savedFileName?: string };
type Mode = "ready" | "recording" | "paused";
const DB_NAME = "voicenote-local";
const STORE = "clips";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "id" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function getClips(): Promise<Clip[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE).objectStore(STORE).getAll();
    request.onsuccess = () => resolve((request.result as Clip[]).sort((a, b) => b.createdAt - a.createdAt));
    request.onerror = () => reject(request.error);
  });
}
async function saveClip(clip: Clip) {
  const db = await openDb();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(clip);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
async function removeClip(id: string) {
  const db = await openDb();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
function timeLabel(seconds: number) {
  const format = new Intl.NumberFormat("fa-IR", { minimumIntegerDigits: 2, useGrouping: false });
  return `${format.format(Math.floor(seconds / 60))}:${format.format(Math.floor(seconds % 60))}`;
}
function dateLabel(timestamp: number) {
  const date = new Date(timestamp);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return `امروز · ${date.toLocaleTimeString("fa-IR", { hour: "2-digit", minute: "2-digit" })}`;
  return date.toLocaleDateString("fa-IR", { month: "short", day: "numeric" }) + ` · ${date.toLocaleTimeString("fa-IR", { hour: "2-digit", minute: "2-digit" })}`;
}
function makeName(clip: Clip) {
  const ext = clip.mime.includes("ogg") ? "ogg" : clip.mime.includes("mp4") ? "m4a" : clip.mime.includes("wav") ? "wav" : "webm";
  return `${clip.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "").trim().replace(/\s+/g, "-") || "یادداشت-صوتی"}.${ext}`;
}

export default function Home() {
  const { theme, toggleTheme } = useTheme();
  const neuralSupported = useMemo(() => isNeuralDenoiseSupported(), []);
  const folderSupported = useMemo(() => isLocalFolderSupported(), []);
  const initialAudioPrefs = useMemo(() => loadAudioFilterPreferences(neuralSupported), [neuralSupported]);
  const initialFolderPrefs = useMemo(() => loadFolderPreferences(), []);
  const [mode, setMode] = useState<Mode>("ready");
  const [starting, setStarting] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [clips, setClips] = useState<Clip[]>([]);
  const [playing, setPlaying] = useState<string | null>(null);
  const [shareClip, setShareClip] = useState<Clip | null>(null);
  const [editingClip, setEditingClip] = useState<Clip | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const pwa = usePwaLifecycle({
    isRecordingActive: mode !== "ready",
    onInstalled: () => toast.success("ویس‌نوت روی دستگاه نصب شد"),
  });
  const [noiseEngine, setNoiseEngine] = useState<NoiseEngine>(initialAudioPrefs.engine);
  const [deepFilterStrength, setDeepFilterStrength] = useState<DeepFilterStrength>(initialAudioPrefs.deepFilterStrength);
  const [voiceGate, setVoiceGate] = useState<VoiceGateMode>(initialAudioPrefs.voiceGate);
  const [activeEngine, setActiveEngine] = useState<NoiseEngine>("off");
  const [engineLoadState, setEngineLoadState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [engineLoadPercent, setEngineLoadPercent] = useState<number | null>(null);
  const [engineRetryToken, setEngineRetryToken] = useState(0);
  const [noiseReduction, setNoiseReduction] = useState(initialAudioPrefs.noiseReduction);
  const [echoCancellation, setEchoCancellation] = useState(initialAudioPrefs.echoCancellation);
  const [folderHandle, setFolderHandle] = useState<DirectoryHandleLike | null>(null);
  const [folderPermission, setFolderPermission] = useState<FolderPermissionState>("prompt");
  const [autoSaveToFolder, setAutoSaveToFolder] = useState(initialFolderPrefs.autoSave);
  const [savingToFolder, setSavingToFolder] = useState(false);
  const [supportedAudioFilters, setSupportedAudioFilters] = useState({ noiseSuppression: true, echoCancellation: true });
  const [liveGraphAvailable, setLiveGraphAvailable] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const folderHandleRef = useRef<DirectoryHandleLike | null>(null);
  const autoSaveToFolderRef = useRef(initialFolderPrefs.autoSave);
  const pipelineRef = useRef<RecordingAudioPipeline | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const waveCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const waveLevelsRef = useRef<number[]>([]);
  const animationFrameRef = useRef<number | null>(null);
  const chunks = useRef<BlobPart[]>([]);
  const startedAt = useRef(0);
  const elapsedBeforePause = useRef(0);
  const finalDuration = useRef(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrls = useRef(new Map<string, string>());

  const refresh = useCallback(async () => {
    try { setClips(await getClips()); }
    catch { toast.error("فضای ذخیره‌سازی این مرورگر در دسترس نیست؛ می‌توانید ضبط‌های جدید را دانلود کنید."); }
  }, []);
  useEffect(() => {
    void refresh();
    if (folderSupported) {
      void getSavedDirectoryHandle().then(async (saved) => {
        if (!saved) return;
        folderHandleRef.current = saved;
        setFolderHandle(saved);
        setFolderPermission(await queryFolderPermission(saved));
      });
    }
    const supported = navigator.mediaDevices?.getSupportedConstraints?.();
    setSupportedAudioFilters({ noiseSuppression: supported?.noiseSuppression ?? false, echoCancellation: supported?.echoCancellation ?? false });
    return () => {
      if (animationFrameRef.current !== null) window.cancelAnimationFrame(animationFrameRef.current);
      pipelineRef.current?.cleanup();
      pipelineRef.current = null;
      analyserRef.current = null;
      recorder.current?.stop();
      stream.current?.getTracks().forEach((track) => track.stop());
      objectUrls.current.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [refresh]);
  useEffect(() => {
    saveAudioFilterPreferences({
      engine: noiseEngine,
      deepFilterStrength,
      voiceGate,
      noiseReduction,
      echoCancellation,
    });
  }, [noiseEngine, deepFilterStrength, voiceGate, noiseReduction, echoCancellation]);
  useEffect(() => {
    autoSaveToFolderRef.current = autoSaveToFolder;
    saveFolderPreferences({ autoSave: autoSaveToFolder });
  }, [autoSaveToFolder]);
  useEffect(() => {
    if (!neuralSupported || noiseEngine === "off") {
      setEngineLoadState("idle");
      setEngineLoadPercent(null);
      return;
    }
    let cancelled = false;
    setEngineLoadState("loading");
    setEngineLoadPercent(0);
    void preloadNoiseEngineAssets(noiseEngine, (progress) => {
      if (!cancelled) setEngineLoadPercent(progress.percent);
    }).then((loaded) => {
      if (!cancelled) {
        setEngineLoadState(loaded ? "ready" : "error");
        setEngineLoadPercent(loaded ? 100 : null);
      }
    });
    return () => { cancelled = true; };
  }, [neuralSupported, noiseEngine, engineRetryToken]);
  useEffect(() => {
    if (!settingsOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSettingsOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [settingsOpen]);
  useEffect(() => {
    if (mode !== "recording") return;
    const timer = window.setInterval(() => setSeconds(elapsedBeforePause.current + Math.floor((Date.now() - startedAt.current) / 1000)), 250);
    return () => window.clearInterval(timer);
  }, [mode]);

  const drawLevelHistogram = useCallback((levels: number[] | null) => {
    const canvas = waveCanvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const pixelRatio = window.devicePixelRatio || 1;
    const pixelWidth = Math.round(bounds.width * pixelRatio);
    const pixelHeight = Math.round(bounds.height * pixelRatio);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    const w = bounds.width;
    const h = bounds.height;
    const midY = h / 2;
    const isDark = document.documentElement.classList.contains("dark");

    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, w, h);

    // Subtle precision center axis
    context.strokeStyle = isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(24, 24, 27, 0.09)";
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(0, midY);
    context.lineTo(w, midY);
    context.stroke();

    const bars = HISTOGRAM_SAMPLE_COUNT;
    const gap = w < 400 ? 2 : 3.5;
    const barWidth = Math.max(1.5, (w - gap * (bars - 1)) / bars);
    const visibleLevels = levels?.slice(-bars) ?? null;
    const firstLevelIndex = visibleLevels ? bars - visibleLevels.length : 0;

    const inkColor = isDark ? "#e4e4e7" : "#27272a";
    const mutedColor = isDark ? "#3f434d" : "#cbc6bc";
    const signalColor = isDark ? "#e85447" : "#d9483b";

    for (let i = 0; i < bars; i++) {
      const levelIndex = i - firstLevelIndex;
      const hasLevel = visibleLevels !== null && levelIndex >= 0;
      const level = hasLevel ? visibleLevels[levelIndex] : 0;
      const isRecent = hasLevel && i >= bars - 4;
      const isHot = hasLevel && level > 0.58;

      if (!levels) {
        // Calm standby calibration ticks — never pretends idle preview is live mic input
        const tickH = i % 6 === 0 ? 10 : 4;
        context.fillStyle = mutedColor;
        context.globalAlpha = i % 6 === 0 ? 0.65 : 0.42;
        context.beginPath();
        context.roundRect(i * (barWidth + gap), midY - tickH / 2, barWidth, tickH, barWidth / 2);
        context.fill();
        continue;
      }

      const height = Math.max(3, Math.min(h * 0.84, 3 + level * h * 1.18));
      const y = (h - height) / 2;
      context.fillStyle = !hasLevel ? mutedColor : isHot || isRecent ? signalColor : inkColor;
      context.globalAlpha = !hasLevel ? 0.22 : isHot || isRecent ? 0.92 : 0.72 + Math.min(level * 0.25, 0.25);
      context.beginPath();
      context.roundRect(i * (barWidth + gap), y, barWidth, height, barWidth / 2);
      context.fill();
    }
    context.globalAlpha = 1;
  }, []);

  useEffect(() => {
    if (mode === "ready") {
      waveLevelsRef.current = [];
      drawLevelHistogram(null);
      return;
    }
    if (mode === "paused") {
      drawLevelHistogram(waveLevelsRef.current);
      return;
    }
    if (mode !== "recording" || !analyserRef.current) return;
    let active = true;
    const analyser = analyserRef.current;
    const samples = new Uint8Array(analyser.fftSize);
    let bucketEnergy = 0;
    let bucketFrames = 0;
    let lastBucketAt = performance.now();
    const update = () => {
      if (!active) return;
      analyser.getByteTimeDomainData(samples);
      const frameRms = calculateRms(samples);
      bucketEnergy += frameRms * frameRms;
      bucketFrames++;
      const now = performance.now();
      if (now - lastBucketAt >= HISTOGRAM_SAMPLE_INTERVAL_MS && bucketFrames > 0) {
        const rms = Math.sqrt(bucketEnergy / bucketFrames);
        waveLevelsRef.current = appendLevelSample(waveLevelsRef.current, rms * 7);
        drawLevelHistogram(waveLevelsRef.current);
        bucketEnergy = 0;
        bucketFrames = 0;
        lastBucketAt = now;
      }
      animationFrameRef.current = window.requestAnimationFrame(update);
    };
    update();
    return () => {
      active = false;
      if (animationFrameRef.current !== null) window.cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    };
  }, [mode, theme, drawLevelHistogram]);

  const chooseLocalFolder = async () => {
    if (!folderSupported) return;
    try {
      const picked = await pickLocalFolder();
      if (!picked) return;
      folderHandleRef.current = picked;
      setFolderHandle(picked);
      const perm = await queryFolderPermission(picked);
      setFolderPermission(perm);
      toast.success(`پوشهٔ «${picked.name}» برای ذخیرهٔ مستقیم انتخاب شد`);
    } catch {
      toast.error("انتخاب پوشه ممکن نشد. دوباره تلاش کنید.");
    }
  };

  const reauthorizeFolder = async () => {
    const handle = folderHandleRef.current;
    if (!handle) return false;
    const perm = await requestFolderPermission(handle);
    setFolderPermission(perm);
    if (perm === "granted") {
      toast.success(`دسترسی به پوشهٔ «${handle.name}» تأیید شد`);
      return true;
    }
    toast.error("دسترسی به پوشه تأیید نشد.");
    return false;
  };

  const disconnectLocalFolder = async () => {
    await clearSavedDirectoryHandle();
    folderHandleRef.current = null;
    setFolderHandle(null);
    setFolderPermission("prompt");
    toast.success("اتصال پوشهٔ دستگاه قطع شد");
  };

  const saveSingleClipToFolder = async (clip: Clip) => {
    let handle = folderHandleRef.current;
    if (!handle) {
      if (!folderSupported) {
        download(clip);
        return;
      }
      try {
        handle = await pickLocalFolder();
        if (!handle) return;
        folderHandleRef.current = handle;
        setFolderHandle(handle);
      } catch {
        toast.error("انتخاب پوشه ممکن نشد.");
        return;
      }
    }
    const perm = await requestFolderPermission(handle);
    setFolderPermission(perm);
    if (perm !== "granted") {
      toast.error("برای ذخیره در پوشه باید اجازهٔ دسترسی بدهید.");
      return;
    }
    try {
      setSavingToFolder(true);
      const fileName = await writeClipToFolder(handle, clip);
      const updatedClip: Clip = { ...clip, savedFileName: fileName };
      try { await saveClip(updatedClip); await refresh(); }
      catch { setClips((current) => current.map((item) => (item.id === clip.id ? updatedClip : item))); }
      toast.success(`در پوشهٔ «${handle.name}» ذخیره شد`);
    } catch {
      toast.error("ذخیره در پوشه ناموفق بود. بررسی کنید پوشه حذف یا جابه‌جا نشده باشد.");
    } finally {
      setSavingToFolder(false);
    }
  };

  const saveUnsavedClipsToFolder = async () => {
    const handle = folderHandleRef.current;
    if (!handle) return;
    const unsaved = clips.filter((clip) => !clip.savedFileName);
    if (unsaved.length === 0) return;
    const perm = await requestFolderPermission(handle);
    setFolderPermission(perm);
    if (perm !== "granted") {
      toast.error("برای ذخیرهٔ فایل‌ها در پوشه باید اجازهٔ دسترسی بدهید.");
      return;
    }
    setSavingToFolder(true);
    let savedCount = 0;
    try {
      for (const clip of unsaved) {
        try {
          const fileName = await writeClipToFolder(handle, clip);
          const updatedClip: Clip = { ...clip, savedFileName: fileName };
          try { await saveClip(updatedClip); } catch { /* session-only clip */ }
          savedCount++;
        } catch {
          // Continue trying remaining clips
        }
      }
      await refresh();
      if (savedCount > 0) {
        toast.success(`${new Intl.NumberFormat("fa-IR").format(savedCount)} فایل در پوشهٔ «${handle.name}» ذخیره شد`);
      } else {
        toast.error("ذخیرهٔ فایل‌ها در پوشه ناموفق بود.");
      }
    } finally {
      setSavingToFolder(false);
    }
  };

  const selectNoiseEngine = (nextEngine: NoiseEngine) => {
    if (!neuralSupported && nextEngine !== "off") return;
    setNoiseEngine(nextEngine);
    if (pipelineRef.current && nextEngine !== activeEngine) {
      toast.info("تغییر موتور حذف نویز از ضبط بعدی اعمال می‌شود.");
    }
  };

  const selectDeepFilterStrength = (nextStrength: DeepFilterStrength) => {
    setDeepFilterStrength(nextStrength);
    if (pipelineRef.current && activeEngine === "deepfilternet") {
      toast.info("تغییر شدت DeepFilterNet3 از ضبط بعدی اعمال می‌شود.");
    }
  };

  const selectVoiceGate = (nextGate: VoiceGateMode) => {
    setVoiceGate(nextGate);
    const activePipeline = pipelineRef.current;
    if (!activePipeline) return;
    if (activePipeline.canAdjustGateLive) {
      if (activePipeline.setVoiceGate(nextGate)) {
        toast.success(nextGate === "off" ? "فیلتر صدای افراد دورتر خاموش شد" : "فیلتر صدای افراد دورتر به‌صورت زنده به‌روزرسانی شد");
      }
    } else if (nextGate !== "off") {
      toast.info("فیلتر صدای افراد دورتر همراه با حذف نویز هوشمند از ضبط بعدی فعال می‌شود.");
    }
  };

  const changeAudioFilter = async (filter: "noiseSuppression" | "echoCancellation", enabled: boolean) => {
    const supported = filter === "noiseSuppression" ? supportedAudioFilters.noiseSuppression : supportedAudioFilters.echoCancellation;
    if (!supported) return;
    const track = stream.current?.getAudioTracks()[0];
    if (track) {
      try {
        const nextNoiseReduction = filter === "noiseSuppression" ? enabled : noiseReduction;
        const nextEchoCancellation = filter === "echoCancellation" ? enabled : echoCancellation;
        const constraints = getMicrophoneConstraints({
          engine: activeEngine,
          deepFilterStrength,
          voiceGate,
          noiseReduction: nextNoiseReduction,
          echoCancellation: nextEchoCancellation,
        });
        await track.applyConstraints(constraints);
      } catch {
        toast.error("مرورگر اجازهٔ تغییر این فیلتر را در حین ضبط نمی‌دهد. تنظیم را پیش از ضبط تغییر دهید.");
        return;
      }
    }
    if (filter === "noiseSuppression") setNoiseReduction(enabled);
    else setEchoCancellation(enabled);
  };

  const start = async () => {
    if (starting || mode !== "ready") return;
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      toast.error("این مرورگر از ضبط صدا پشتیبانی نمی‌کند. نسخهٔ جدید Chrome یا Safari را امتحان کنید."); return;
    }
    setStarting(true);
    let acquiredStream: MediaStream | null = null;
    try {
      const micConstraints = getMicrophoneConstraints({
        engine: noiseEngine,
        deepFilterStrength,
        voiceGate,
        noiseReduction,
        echoCancellation,
      });
      const micStream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints });
      acquiredStream = micStream;
      stream.current = micStream;
      if (folderHandleRef.current && autoSaveToFolderRef.current) {
        const currentPerm = await queryFolderPermission(folderHandleRef.current);
        if (currentPerm === "prompt") {
          const grantedPerm = await requestFolderPermission(folderHandleRef.current);
          setFolderPermission(grantedPerm);
        } else {
          setFolderPermission(currentPerm);
        }
      }
      const pipeline = await createRecordingAudioPipeline(micStream, {
        engine: noiseEngine,
        deepFilterStrength,
        voiceGate,
      });
      pipelineRef.current = pipeline;
      analyserRef.current = pipeline.analyser;
      setLiveGraphAvailable(Boolean(pipeline.analyser));
      setActiveEngine(pipeline.activeEngine);
      if (pipeline.activeEngine !== "off") setEngineLoadState("ready");
      if (noiseEngine === "deepfilternet" && pipeline.activeEngine === "rnnoise") {
        toast.warning("DeepFilterNet3 آماده نشد؛ ضبط به‌طور خودکار با فیلتر سبک RNNoise ادامه یافت.");
      } else if (noiseEngine !== "off" && pipeline.activeEngine === "off" && pipeline.fallbackReason) {
        toast.warning("فیلتر هوشمند آماده نشد؛ ضبط با فیلترهای معمولی مرورگر ادامه یافت.");
      }
      const mime = ["audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/mp4", "audio/webm"].find((type) => MediaRecorder.isTypeSupported(type));
      let mediaRecorder: MediaRecorder;
      try {
        mediaRecorder = new MediaRecorder(
          pipeline.recordingStream,
          mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : { audioBitsPerSecond: 32000 }
        );
      } catch {
        mediaRecorder = new MediaRecorder(pipeline.recordingStream, mime ? { mimeType: mime } : undefined);
      }
      recorder.current = mediaRecorder;
      chunks.current = [];
      elapsedBeforePause.current = 0;
      setSeconds(0);
      startedAt.current = Date.now();
      mediaRecorder.ondataavailable = (event) => { if (event.data.size) chunks.current.push(event.data); };
      mediaRecorder.onstop = async () => {
        if (animationFrameRef.current !== null) window.cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
        analyserRef.current = null;
        pipelineRef.current?.cleanup();
        pipelineRef.current = null;
        setActiveEngine("off");
        micStream.getTracks().forEach((track) => track.stop());
        stream.current = null;
        const rawBlob = new Blob(chunks.current, { type: mediaRecorder.mimeType || "audio/webm" });
        if (!rawBlob.size) { toast.error("صدایی ضبط نشد. دوباره تلاش کنید."); setMode("ready"); return; }
        const canPlayOgg = Boolean(audioRef.current?.canPlayType("audio/ogg; codecs=opus"));
        const blob = canPlayOgg ? await optimizeRecordingForVoiceNote(rawBlob) : rawBlob;
        const createdAt = Date.now();
        const clip: Clip = { id: crypto.randomUUID(), title: `یادداشت صوتی ${new Date(createdAt).toLocaleTimeString("fa-IR", { hour: "2-digit", minute: "2-digit" })}`, createdAt, duration: finalDuration.current, mime: blob.type, blob };
        let savedFolderName: string | null = null;
        let folderWriteFailed = false;
        const activeFolder = folderHandleRef.current;
        if (activeFolder && autoSaveToFolderRef.current) {
          const perm = await queryFolderPermission(activeFolder);
          setFolderPermission(perm);
          if (perm === "granted") {
            try {
              clip.savedFileName = await writeClipToFolder(activeFolder, clip);
              savedFolderName = activeFolder.name;
            } catch {
              folderWriteFailed = true;
            }
          }
        }
        try {
          await saveClip(clip);
          await refresh();
          if (savedFolderName) {
            toast.success(`ذخیره شد و مستقیم در پوشهٔ «${savedFolderName}» قرار گرفت`);
          } else if (folderWriteFailed) {
            toast.warning("ضبط در مرورگر ذخیره شد، اما نوشتن در پوشهٔ دستگاه ناموفق بود.");
          } else {
            toast.success("ضبط روی همین دستگاه ذخیره شد");
          }
        } catch {
          setClips((current) => [clip, ...current]);
          if (savedFolderName) {
            toast.success(`فایل مستقیم در پوشهٔ «${savedFolderName}» ذخیره شد`);
          } else {
            toast.warning("فعلاً فقط برای این نشست نگه داشته شد؛ برای داشتن نسخهٔ ماندگار، آن را دانلود کنید.");
          }
        }
        setMode("ready");
      };
      mediaRecorder.start(250);
      setMode("recording");
    } catch (error) {
      if (animationFrameRef.current !== null) window.cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
      analyserRef.current = null;
      pipelineRef.current?.cleanup();
      pipelineRef.current = null;
      setActiveEngine("off");
      acquiredStream?.getTracks().forEach((track) => track.stop());
      stream.current = null;
      const err = error as DOMException;
      toast.error(err.name === "NotAllowedError" ? "دسترسی به میکروفون مسدود شده است. از تنظیمات مرورگر اجازه دهید و دوباره تلاش کنید." : "میکروفون شروع نشد. بررسی کنید برنامهٔ دیگری از آن استفاده نکند.");
    } finally {
      setStarting(false);
    }
  };
  const pause = () => {
    if (mode === "recording" && recorder.current?.state === "recording") {
      elapsedBeforePause.current += Math.floor((Date.now() - startedAt.current) / 1000);
      recorder.current.pause(); setMode("paused"); setSeconds(elapsedBeforePause.current);
    } else if (mode === "paused" && recorder.current?.state === "paused") {
      void pipelineRef.current?.resumeContext();
      startedAt.current = Date.now(); recorder.current.resume(); setMode("recording");
    }
  };
  const stop = () => {
    if (recorder.current && recorder.current.state !== "inactive") {
      finalDuration.current = elapsedBeforePause.current + (mode === "recording" ? Math.floor((Date.now() - startedAt.current) / 1000) : 0);
      setSeconds(finalDuration.current);
      recorder.current.stop();
    }
  };
  const urlFor = (clip: Clip) => {
    let url = objectUrls.current.get(clip.id);
    if (!url) { url = URL.createObjectURL(clip.blob); objectUrls.current.set(clip.id, url); }
    return url;
  };
  const download = (clip: Clip, announce = true) => {
    const anchor = document.createElement("a"); anchor.href = urlFor(clip); anchor.download = makeName(clip); anchor.click();
    if (announce) toast.success("فایل صوتی دانلود شد");
  };
  const remove = async (clip: Clip) => {
    try { await removeClip(clip.id); } catch { /* session-only clip */ }
    const url = objectUrls.current.get(clip.id); if (url) URL.revokeObjectURL(url);
    objectUrls.current.delete(clip.id); setClips((current) => current.filter((item) => item.id !== clip.id));
    if (playing === clip.id) { audioRef.current?.pause(); setPlaying(null); }
    toast.success("ضبط از این دستگاه حذف شد");
  };
  const handleSaveEditedClip = async (result: EditedClipResult) => {
    if (!editingClip) return;
    if (playing === editingClip.id) {
      audioRef.current?.pause();
      setPlaying(null);
    }

    const nextClip: Clip =
      result.mode === "copy"
        ? {
            id: crypto.randomUUID(),
            title: result.title,
            createdAt: Date.now(),
            duration: result.duration,
            mime: result.mime,
            blob: result.blob,
          }
        : {
            ...editingClip,
            title: result.title,
            duration: result.duration,
            mime: result.mime,
            blob: result.blob,
            savedFileName: undefined,
          };

    if (result.mode === "replace") {
      const oldUrl = objectUrls.current.get(editingClip.id);
      if (oldUrl) {
        URL.revokeObjectURL(oldUrl);
        objectUrls.current.delete(editingClip.id);
      }
    }

    let savedFolderName: string | null = null;
    const activeFolder = folderHandleRef.current;
    if (activeFolder && autoSaveToFolderRef.current) {
      const perm = await queryFolderPermission(activeFolder);
      setFolderPermission(perm);
      if (perm === "granted") {
        try {
          nextClip.savedFileName = await writeClipToFolder(activeFolder, nextClip);
          savedFolderName = activeFolder.name;
        } catch {
          // Keep edited clip saved in IndexedDB even if folder write fails
        }
      }
    }

    try {
      await saveClip(nextClip);
      await refresh();
      if (savedFolderName) {
        toast.success(
          result.mode === "copy"
            ? `نسخهٔ ویرایش‌شده ساخته شد و در پوشهٔ «${savedFolderName}» ذخیره شد`
            : `ضبط ویرایش شد و در پوشهٔ «${savedFolderName}» ذخیره شد`
        );
      } else {
        toast.success(result.mode === "copy" ? "نسخهٔ ویرایش‌شده ذخیره شد" : "تغییرات روی ضبط ذخیره شد");
      }
    } catch {
      setClips((current) =>
        result.mode === "copy"
          ? [nextClip, ...current]
          : current.map((item) => (item.id === nextClip.id ? nextClip : item))
      );
      toast.warning("ویرایش برای این نشست ذخیره شد؛ برای نگهداری دائمی آن را دانلود کنید.");
    }
  };

  const play = (clip: Clip) => {
    if (playing === clip.id) { audioRef.current?.pause(); setPlaying(null); return; }
    if (!audioRef.current) return;
    audioRef.current.src = urlFor(clip); audioRef.current.play().then(() => setPlaying(clip.id)).catch(() => toast.error("پخش این ضبط ممکن نیست."));
  };
  const tryShareAudioFile = async (clip: Clip) => {
    const shareMime = (clip.mime || "audio/ogg").split(";")[0].trim() || "audio/ogg";
    const file = new File([clip.blob], makeName(clip), { type: shareMime });
    const nav = navigator as Navigator & { canShare?: (data?: ShareData) => boolean; share?: (data?: ShareData) => Promise<void> };
    if (!nav.share || (nav.canShare && !nav.canShare({ files: [file] }))) return false;
    try {
      await nav.share({ files: [file], title: clip.title });
      setShareClip(null);
      return true;
    } catch (error) {
      return (error as DOMException).name === "AbortError";
    }
  };
  const shareNative = async (clip: Clip) => {
    if (!await tryShareAudioFile(clip)) setShareClip(clip);
  };
  const shareFileOrDownload = async (clip: Clip) => {
    if (await tryShareAudioFile(clip)) return;
    download(clip, false);
    toast.info("فایل دانلود شد؛ در گفت‌وگوی واتساپ یا پیام‌رسان، گزینهٔ پیوست را بزنید و فایل را انتخاب کنید.");
  };
  const shareText = encodeURIComponent(`یادداشت صوتی: ${shareClip?.title ?? ""}. ابتدا فایل صوتی را دانلود کنید و سپس آن را به پیام پیوست کنید.`);
  const shareUrl = encodeURIComponent(window.location.origin);
  const links = useMemo(() => ({
    telegram: `https://t.me/share/url?url=${shareUrl}&text=${shareText}`,
    bale: "https://ble.ir/",
  }), [shareText, shareUrl]);
  const copyNote = async () => {
    try { await navigator.clipboard.writeText(`${shareClip?.title ?? "یادداشت صوتی"} — فایل صوتی روی دستگاه من ذخیره شده است.`); toast.success("متن کپی شد. فایل صوتی دانلودشده را در گفتگو پیوست کنید."); }
    catch { toast.error("دسترسی به کلیپ‌بورد در این مرورگر ممکن نیست."); }
  };
  const handlePwaInstall = async () => {
    const outcome = await pwa.triggerNativeInstall();
    if (outcome === "dismissed") {
      toast.info("هر زمان خواستید می‌توانید از دکمهٔ «نصب» در نوار بالا برنامه را نصب کنید.");
    }
  };

  const handleManualUpdateCheck = async () => {
    const outcome = await pwa.checkForUpdate();
    if (outcome === "up-to-date") {
      toast.success("ویس‌نوت روی آخرین نسخه است.");
    } else if (outcome === "unsupported") {
      toast.info("بررسی خودکار به‌روزرسانی در نسخهٔ منتشرشده (HTTPS / GitHub Pages) فعال است.");
    } else if (outcome === "error") {
      toast.error("بررسی به‌روزرسانی ناموفق بود؛ اتصال اینترنت را بررسی کنید.");
    }
  };

  const handleThemeToggle = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!toggleTheme) return;
    const rect = event.currentTarget.getBoundingClientRect();
    toggleTheme({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  };

  const activeFilterSummary = useMemo(() => {
    if (!neuralSupported) return "فیلتر داخلی مرورگر";
    if (activeEngine === "deepfilternet" && mode !== "ready") {
      return voiceGate !== "off" ? "DeepFilterNet3 · حذف صدای دورتر" : "DeepFilterNet3 فعال";
    }
    if (activeEngine === "rnnoise" && mode !== "ready") return "RNNoise فعال";
    if (noiseEngine === "deepfilternet") {
      if (engineLoadState === "loading") {
        const pct = engineLoadPercent && engineLoadPercent > 0 && engineLoadPercent < 100
          ? ` (${new Intl.NumberFormat("fa-IR").format(engineLoadPercent)}٪)`
          : "...";
        return `در حال دانلود DeepFilterNet3${pct}`;
      }
      if (engineLoadState === "error") return "خطا در بارگذاری DeepFilterNet3 — تلاش مجدد";
      return voiceGate !== "off" ? "DeepFilterNet3 · Noise Gate" : "DeepFilterNet3";
    }
    if (noiseEngine === "rnnoise") {
      if (engineLoadState === "loading") return "در حال آماده‌سازی RNNoise...";
      if (engineLoadState === "error") return "خطا در بارگذاری RNNoise — تلاش مجدد";
      return "RNNoise";
    }
    return "حذف نویز هوشمند: خاموش";
  }, [neuralSupported, activeEngine, mode, voiceGate, noiseEngine, engineLoadState, engineLoadPercent]);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <a className="brand" href="#top" aria-label="صفحهٔ اصلی ویس‌نوت">
            <span className="brand-mark"><AudioLines size={18} strokeWidth={2.3} /></span>
            <span className="brand-word">ویس‌نوت</span>
          </a>

          <div className="top-actions">
            {pwa.updateAvailable && (
              <button
                type="button"
                className="topbar-chip pwa-update-chip"
                onClick={pwa.openUpdateModal}
                title="نسخهٔ جدید ویس‌نوت آماده است"
              >
                <span className="pwa-update-dot" aria-hidden="true" />
                <RefreshCw size={13} />
                <span>به‌روزرسانی</span>
              </button>
            )}
            {!pwa.isInstalled ? (
              <button
                type="button"
                className="topbar-chip"
                onClick={pwa.openInstallModal}
                title="نصب ویس‌نوت به‌عنوان برنامهٔ مستقل"
              >
                <Smartphone size={14} />
                <span>نصب</span>
              </button>
            ) : (
              <span className="installed-pill"><Check size={13} /> نصب‌شده</span>
            )}
            {toggleTheme && (
              <button
                type="button"
                className={`theme-toggle-btn ${theme === "dark" ? "is-dark" : ""}`}
                title={theme === "dark" ? "حالت روشن" : "حالت تاریک"}
                aria-label={theme === "dark" ? "تغییر به حالت روشن" : "تغییر به حالت تاریک"}
                aria-pressed={theme === "dark"}
                onClick={handleThemeToggle}
              >
                <span className="theme-track-decor" aria-hidden="true">
                  <i className="theme-star star-1" />
                  <i className="theme-star star-2" />
                  <i className="theme-cloud" />
                </span>
                <span className="theme-thumb" aria-hidden="true">
                  <span className="theme-icon theme-icon-sun"><Sun size={14} strokeWidth={2.3} /></span>
                  <span className="theme-icon theme-icon-moon"><Moon size={13} strokeWidth={2.3} /></span>
                </span>
              </button>
            )}
            <button
              type="button"
              className="topbar-chip settings-trigger"
              title="تنظیمات ضبط و فیلترها"
              aria-label="باز کردن تنظیمات ضبط"
              onClick={() => setSettingsOpen(true)}
            >
              <Settings2 size={15} />
              <span className="topbar-chip-label">تنظیمات</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              title="اطلاعات حریم خصوصی"
              aria-label="اطلاعات حریم خصوصی"
              onClick={() => toast("ضبط‌های شما روی همین دستگاه می‌مانند. هیچ فایلی به سرور ارسال نمی‌شود.")}
            >
              <CircleHelp size={17} />
            </button>
          </div>
        </div>
      </header>

      <main id="top" className="main-content">
        <section className="recorder-section" aria-label="ضبط‌صوت">
          <div className={`recorder-card ${mode === "recording" ? "recording-card" : ""}`}>
            <div className="deck-head">
              <div className="deck-status">
                <span className={`status-dot ${mode === "recording" ? "is-live" : mode === "paused" ? "is-paused" : ""}`} />
                <span className="deck-status-text">
                  {mode === "recording" ? "در حال ضبط" : mode === "paused" ? "مکث موقت" : "آمادهٔ ضبط"}
                </span>
              </div>
              {neuralSupported && (
                <button
                  type="button"
                  className={`deck-filter-chip ${noiseEngine !== "off" ? "is-on" : ""}`}
                  onClick={() => {
                    if (engineLoadState === "error") {
                      setEngineRetryToken((n) => n + 1);
                      return;
                    }
                    setSettingsOpen(true);
                  }}
                  aria-label="تنظیمات حذف نویز هوشمند"
                >
                  <Sparkles size={12} />
                  <span>{activeFilterSummary}</span>
                </button>
              )}
            </div>

            <div className="deck-clock-row">
              <span className="timer" dir="ltr">{timeLabel(seconds)}</span>
              <span className="deck-format-meta" dir="ltr">OGG OPUS · 48 kHz · MONO</span>
            </div>

            <div
              className={`waveform ${mode === "recording" ? "wave-active" : ""} ${mode === "paused" ? "wave-paused" : ""}`}
              role="img"
              aria-label={mode === "recording" ? liveGraphAvailable ? "نمودار میله‌ای بلندی صدای چند ثانیهٔ اخیر" : "ضبط در حال انجام است؛ نمایش زنده در این مرورگر در دسترس نیست" : mode === "paused" ? "نمودار شدت صدا هنگام مکث ثابت است" : "وضعیت آمادهٔ ضبط"}
            >
              <canvas className="waveform-canvas" ref={waveCanvasRef} aria-hidden="true" />
            </div>

            <div className="deck-controls-bar">
              <div className="record-controls">
                {mode === "ready" ? (
                  <button
                    type="button"
                    className="record-button"
                    disabled={starting}
                    onClick={() => void start()}
                    aria-label="شروع ضبط"
                  >
                    <span><Mic size={24} strokeWidth={2.2} /></span>
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="secondary-control"
                      onClick={pause}
                      aria-label={mode === "paused" ? "ادامهٔ ضبط" : "مکث ضبط"}
                      title={mode === "paused" ? "ادامه" : "مکث"}
                    >
                      {mode === "paused" ? <Play size={18} fill="currentColor" /> : <Pause size={18} fill="currentColor" />}
                    </button>
                    <button
                      type="button"
                      className="record-button stop-record"
                      onClick={stop}
                      aria-label="پایان و ذخیرهٔ ضبط"
                      title="پایان و ذخیره"
                    >
                      <span><Square size={18} fill="currentColor" /></span>
                    </button>
                    <span className="control-spacer" aria-hidden="true" />
                  </>
                )}
              </div>

              <p className="record-hint">
                {mode === "ready"
                  ? "برای شروع ضبط دکمه را بزنید — فایل به‌صورت محلی ذخیره می‌شود."
                  : mode === "paused"
                    ? "ضبط متوقف است؛ برای ادامه دکمهٔ پخش یا برای ذخیره دکمهٔ پایان را بزنید."
                    : liveGraphAvailable
                      ? "سطح ورودی زنده (۱۱ ثانیهٔ اخیر)"
                      : "ضبط فعال است (نمایشگر زنده در این مرورگر در دسترس نیست)."}
              </p>
            </div>
          </div>
        </section>

        <div className="studio-secondary">
          <section className="library-section" aria-label="ضبط‌های ذخیره‌شدهٔ شما">
            <div className="section-heading">
              <div className="section-heading-title">
                <h2>ضبط‌ها</h2>
                <span className="count">{new Intl.NumberFormat("fa-IR").format(clips.length)}</span>
              </div>
              {folderHandle ? (
                <button
                  type="button"
                  className={`folder-badge ${folderPermission === "granted" ? "is-connected" : "needs-perm"}`}
                  onClick={() => (folderPermission === "granted" ? setSettingsOpen(true) : void reauthorizeFolder())}
                  title={folderPermission === "granted" ? `پوشهٔ متصل: ${folderHandle.name}` : "برای ذخیرهٔ مستقیم، دسترسی پوشه را تأیید کنید"}
                >
                  <FolderCheck size={14} />
                  <span>{folderPermission === "granted" ? folderHandle.name : `تأیید: ${folderHandle.name}`}</span>
                </button>
              ) : folderSupported ? (
                <button
                  type="button"
                  className="folder-badge"
                  onClick={() => void chooseLocalFolder()}
                  title="انتخاب پوشه روی دستگاه برای ذخیرهٔ مستقیم ضبط‌ها"
                >
                  <FolderOpen size={14} />
                  <span>اتصال پوشه</span>
                </button>
              ) : (
                <span className="local-badge"><Smartphone size={13} /> حافظهٔ محلی</span>
              )}
            </div>

            {clips.length === 0 ? (
              <div className="empty-state">
                <span className="empty-icon"><Headphones size={20} strokeWidth={1.9} /></span>
                <div>
                  <strong>هنوز ضبطی ثبت نشده است</strong>
                  <p>پس از پایان هر ضبط، فایل صوتی اینجا برای پخش، برش و اشتراک‌گذاری آماده می‌شود.</p>
                </div>
              </div>
            ) : (
              <div className="clip-list">
                {clips.map((clip) => (
                  <article className={`clip-row ${playing === clip.id ? "is-active-clip" : ""}`} key={clip.id}>
                    <button
                      type="button"
                      className={`play-button ${playing === clip.id ? "is-playing" : ""}`}
                      aria-label={playing === clip.id ? "مکث پخش" : `پخش ${clip.title}`}
                      onClick={() => play(clip)}
                    >
                      {playing === clip.id ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
                    </button>
                    <div className="clip-info">
                      <strong>{clip.title}</strong>
                      <span className="clip-meta-row">
                        <bdi>{dateLabel(clip.createdAt)}</bdi>
                        <i>·</i>
                        <bdi dir="ltr">{timeLabel(clip.duration)}</bdi>
                        {clip.savedFileName && <em className="saved-folder-tag"><FolderCheck size={11} /> در پوشه</em>}
                      </span>
                    </div>
                    <div className="clip-actions">
                      <button
                        type="button"
                        onClick={() => {
                          if (playing === clip.id) {
                            audioRef.current?.pause();
                            setPlaying(null);
                          }
                          setEditingClip(clip);
                        }}
                        aria-label={`ویرایش ${clip.title}`}
                        title="برش و ویرایش صدا"
                      >
                        <Scissors size={16} />
                      </button>
                      {folderHandle && !clip.savedFileName && (
                        <button
                          type="button"
                          disabled={savingToFolder}
                          onClick={() => void saveSingleClipToFolder(clip)}
                          aria-label={`ذخیرهٔ ${clip.title} در پوشهٔ ${folderHandle.name}`}
                          title={`ذخیره در پوشهٔ ${folderHandle.name}`}
                        >
                          <FolderSync size={16} />
                        </button>
                      )}
                      <button type="button" onClick={() => void shareNative(clip)} aria-label={`اشتراک‌گذاری ${clip.title}`} title="اشتراک‌گذاری"><Share2 size={16} /></button>
                      <button type="button" onClick={() => download(clip)} aria-label={`دانلود ${clip.title}`} title="دانلود فایل"><Download size={16} /></button>
                      <button type="button" className="delete-action" onClick={() => void remove(clip)} aria-label={`حذف ${clip.title}`} title="حذف"><Trash2 size={15} /></button>
                    </div>
                  </article>
                ))}
              </div>
            )}

            <div className="library-footer">
              <span><FileAudio2 size={13} /> ذخیرهٔ محلی روی همین دستگاه</span>
              {folderHandle && clips.some((c) => !c.savedFileName) ? (
                <button type="button" className="footer-sync-btn" disabled={savingToFolder} onClick={() => void saveUnsavedClipsToFolder()}>
                  <FolderSync size={13} />
                  <span>{savingToFolder ? "در حال ذخیره..." : "ذخیرهٔ همه در پوشه"}</span>
                </button>
              ) : (
                <span>بدون آپلود ابری</span>
              )}
            </div>
          </section>
        </div>
      </main>
      <audio ref={audioRef} onEnded={() => setPlaying(null)} onPause={() => setPlaying(null)} hidden />

      {settingsOpen && <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setSettingsOpen(false); }} role="presentation">
        <section className="share-modal settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" aria-describedby="settings-description">
          <div className="settings-header">
            <div className="settings-header-title">
              <span className="modal-icon"><Settings2 size={19} /></span>
              <div>
                <h2 id="settings-title">تنظیمات ضبط</h2>
                <p id="settings-description">پردازش صدا کاملاً روی همین دستگاه انجام می‌شود</p>
              </div>
            </div>
            <button type="button" className="modal-close" onClick={() => setSettingsOpen(false)} aria-label="بستن تنظیمات"><X size={18} /></button>
          </div>

          <div className="settings-body">
            <div className="settings-card settings-card-ai" aria-label="حذف نویز هوشمند محلی">
              <div className="settings-card-head">
                <span className="settings-card-title"><Sparkles size={15} /> حذف نویز هوشمند</span>
                <span className={`settings-status-badge ${activeEngine !== "off" && mode !== "ready" ? "is-live" : engineLoadState === "loading" || engineLoadState === "error" ? "is-loading" : ""}`}>
                  {!neuralSupported
                    ? "پشتیبانی نمی‌شود"
                    : activeEngine !== "off" && mode !== "ready"
                      ? "فعال در ضبط"
                      : engineLoadState === "loading"
                        ? engineLoadPercent && engineLoadPercent > 0 && engineLoadPercent < 100
                          ? `در حال دانلود (${new Intl.NumberFormat("fa-IR").format(engineLoadPercent)}٪)`
                          : "در حال آماده‌سازی..."
                        : engineLoadState === "error"
                          ? "خطا در دانلود"
                          : noiseEngine === "off"
                            ? "خاموش"
                            : engineLoadState === "ready"
                              ? "آماده · محلی"
                              : "محلی"}
                </span>
              </div>

              <div className="setting-group">
                <div className="setting-group-label">موتور حذف نویز</div>
                <div className="segmented-control" role="radiogroup" aria-label="انتخاب موتور حذف نویز">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={noiseEngine === "deepfilternet"}
                    disabled={!neuralSupported}
                    className={`segment-btn ${noiseEngine === "deepfilternet" ? "is-selected" : ""}`}
                    onClick={() => selectNoiseEngine("deepfilternet")}
                  >
                    <strong>قوی</strong>
                    <small>DeepFilterNet3</small>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={noiseEngine === "rnnoise"}
                    disabled={!neuralSupported}
                    className={`segment-btn ${noiseEngine === "rnnoise" ? "is-selected" : ""}`}
                    onClick={() => selectNoiseEngine("rnnoise")}
                  >
                    <strong>سبک</strong>
                    <small>RNNoise</small>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={noiseEngine === "off"}
                    className={`segment-btn ${noiseEngine === "off" ? "is-selected" : ""}`}
                    onClick={() => selectNoiseEngine("off")}
                  >
                    <strong>خاموش</strong>
                    <small>فقط مرورگر</small>
                  </button>
                </div>
              </div>

              {noiseEngine === "deepfilternet" && (
                <div className="setting-group">
                  <div className="setting-group-label">شدت حذف نویز</div>
                  <div className="segmented-control" role="radiogroup" aria-label="شدت حذف نویز">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={deepFilterStrength === "balanced"}
                      className={`segment-btn ${deepFilterStrength === "balanced" ? "is-selected" : ""}`}
                      onClick={() => selectDeepFilterStrength("balanced")}
                    >
                      <strong>متعادل</strong>
                      <small>طبیعی‌تر</small>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={deepFilterStrength === "strong"}
                      className={`segment-btn ${deepFilterStrength === "strong" ? "is-selected" : ""}`}
                      onClick={() => selectDeepFilterStrength("strong")}
                    >
                      <strong>قوی</strong>
                      <small>پیشنهادی</small>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={deepFilterStrength === "max"}
                      className={`segment-btn ${deepFilterStrength === "max" ? "is-selected" : ""}`}
                      onClick={() => selectDeepFilterStrength("max")}
                    >
                      <strong>حداکثر</strong>
                      <small>حذف شدید</small>
                    </button>
                  </div>
                </div>
              )}

              {noiseEngine !== "off" && (
                <div className="setting-group">
                  <div className="setting-group-label">فیلتر صدای افراد دورتر (Noise Gate)</div>
                  <div className="segmented-control" role="radiogroup" aria-label="فیلتر صدای افراد دورتر">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={voiceGate === "off"}
                      className={`segment-btn ${voiceGate === "off" ? "is-selected" : ""}`}
                      onClick={() => selectVoiceGate("off")}
                    >
                      <strong>خاموش</strong>
                      <small>بدون قطع سکوت</small>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={voiceGate === "gentle"}
                      className={`segment-btn ${voiceGate === "gentle" ? "is-selected" : ""}`}
                      onClick={() => selectVoiceGate("gentle")}
                    >
                      <strong>ملایم</strong>
                      <small>همهمهٔ دور</small>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={voiceGate === "strong"}
                      className={`segment-btn ${voiceGate === "strong" ? "is-selected" : ""}`}
                      onClick={() => selectVoiceGate("strong")}
                    >
                      <strong>قوی</strong>
                      <small>افراد اتاق</small>
                    </button>
                  </div>
                </div>
              )}

              <div className="settings-tip">
                <ShieldCheck size={15} />
                <span>با فعال بودن فیلتر هوشمند، تقویت خودکار میکروفون (AGC) خاموش می‌شود تا صدای اطرافیان بین جملات شما بلند نشود.</span>
              </div>
            </div>

            <div className="settings-secondary-col">
              <div className="settings-card settings-card-folder" aria-label="پوشهٔ ذخیرهٔ محلی">
                <div className="settings-card-head">
                  <span className="settings-card-title"><FolderOpen size={15} /> ذخیرهٔ مستقیم در پوشه</span>
                  <span className={`settings-status-badge ${!folderSupported ? "settings-status-neutral" : folderHandle && folderPermission === "granted" ? "is-live" : "settings-status-amber"}`}>
                    {!folderSupported
                      ? "پشتیبانی نمی‌شود"
                      : folderHandle
                        ? folderPermission === "granted"
                          ? "متصل"
                          : "نیاز به تأیید"
                        : "انتخاب‌نشده"}
                  </span>
                </div>

                {!folderSupported ? (
                  <p className="folder-unsupported-note">
                    مرورگر فعلی از دسترسی مستقیم به پوشه پشتیبانی نمی‌کند (در Chrome و Edge در دسترس است). همچنان می‌توانید از دکمهٔ دانلود برای ذخیرهٔ فایل‌ها استفاده کنید.
                  </p>
                ) : !folderHandle ? (
                  <>
                    <p className="folder-desc">یک پوشه روی دستگاه انتخاب کنید تا هر ضبط به‌صورت خودکار و مستقیم به‌عنوان فایل صوتی در آن ذخیره شود.</p>
                    <button type="button" className="folder-pick-btn" onClick={() => void chooseLocalFolder()}>
                      <FolderOpen size={16} />
                      <span>انتخاب پوشهٔ ذخیره</span>
                    </button>
                  </>
                ) : (
                  <div className="folder-connected-box">
                    <div className="folder-selected-row">
                      <span className="folder-selected-icon"><FolderCheck size={16} /></span>
                      <div className="folder-selected-copy">
                        <strong>{folderHandle.name}</strong>
                        <small>{folderPermission === "granted" ? "آمادهٔ ذخیرهٔ مستقیم فایل‌های صوتی" : "برای نوشتن فایل، دسترسی را دوباره تأیید کنید"}</small>
                      </div>
                    </div>

                    <div className="folder-action-row">
                      {folderPermission !== "granted" && (
                        <button type="button" className="folder-mini-btn is-primary" onClick={() => void reauthorizeFolder()}>
                          <Check size={14} /> تأیید دسترسی
                        </button>
                      )}
                      <button type="button" className="folder-mini-btn" onClick={() => void chooseLocalFolder()}>
                        <FolderOpen size={14} /> تغییر پوشه
                      </button>
                      <button type="button" className="folder-mini-btn is-danger" onClick={() => void disconnectLocalFolder()}>
                        <FolderX size={14} /> قطع اتصال
                      </button>
                    </div>

                    <button
                      type="button"
                      role="switch"
                      aria-checked={autoSaveToFolder}
                      className={`settings-switch-row ${autoSaveToFolder ? "is-on" : ""}`}
                      onClick={() => setAutoSaveToFolder((prev) => !prev)}
                    >
                      <span className="switch-copy">
                        <strong>ذخیرهٔ خودکار پس از هر ضبط</strong>
                        <small>فایل صوتی بلافاصله در این پوشه ذخیره شود</small>
                      </span>
                      <span className="modern-switch" aria-hidden="true"><i /></span>
                    </button>
                  </div>
                )}
              </div>

              <div className="settings-card settings-card-browser" aria-label="فیلترهای میکروفون">
                <div className="settings-card-head">
                  <span className="settings-card-title"><Waves size={15} /> فیلترهای میکروفون</span>
                  <span className="settings-status-badge settings-status-neutral">داخلی مرورگر</span>
                </div>
                <div className="settings-switch-list">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={echoCancellation}
                    disabled={!supportedAudioFilters.echoCancellation}
                    className={`settings-switch-row ${echoCancellation ? "is-on" : ""}`}
                    onClick={() => void changeAudioFilter("echoCancellation", !echoCancellation)}
                  >
                    <span className="switch-copy">
                      <strong>کاهش پژواک</strong>
                      <small>{supportedAudioFilters.echoCancellation ? "بازگشت صدا از بلندگو کمتر شود" : "در این مرورگر پشتیبانی نمی‌شود"}</small>
                    </span>
                    <span className="modern-switch" aria-hidden="true"><i /></span>
                  </button>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={noiseEngine === "off" && noiseReduction}
                    disabled={!supportedAudioFilters.noiseSuppression || noiseEngine !== "off"}
                    className={`settings-switch-row ${noiseEngine === "off" && noiseReduction ? "is-on" : ""} ${noiseEngine !== "off" ? "is-auto-off" : ""}`}
                    onClick={() => void changeAudioFilter("noiseSuppression", !noiseReduction)}
                  >
                    <span className="switch-copy">
                      <strong>کاهش نویز مرورگر</strong>
                      <small>
                        {!supportedAudioFilters.noiseSuppression
                          ? "در این مرورگر پشتیبانی نمی‌شود"
                          : noiseEngine !== "off"
                            ? "خودکار خاموش — فیلتر هوشمند جایگزین شده است"
                            : "صدای محیط کمتر شنیده شود"}
                      </small>
                    </span>
                    <span className="modern-switch" aria-hidden="true"><i /></span>
                  </button>
                </div>
              </div>
            </div>

            <div className="settings-full-row">
              <LocalAiModelsCard />
            </div>

            <div className="settings-full-row">
              <div className="settings-card settings-card-pwa" aria-label="نصب و به‌روزرسانی برنامه">
                <div className="settings-card-head">
                  <span className="settings-card-title"><Smartphone size={15} /> برنامه و به‌روزرسانی (PWA)</span>
                  <span className={`settings-status-badge ${pwa.updateAvailable ? "is-loading" : pwa.isInstalled ? "is-live" : ""}`}>
                    {pwa.updateAvailable ? "نسخهٔ جدید آماده" : pwa.isInstalled ? "نصب‌شده" : "نسخهٔ وب"}
                  </span>
                </div>
                <div className="pwa-settings-row">
                  <div className="pwa-settings-meta">
                    <strong>{pwa.isInstalled ? "اجرای مستقل روی دستگاه فعال است" : "قابل نصب روی دسکتاپ، تبلت و موبایل"}</strong>
                    <small>v{pwa.appVersion}</small>
                  </div>
                  <div className="pwa-settings-actions">
                    {!pwa.isInstalled && (
                      <button
                        type="button"
                        className="folder-mini-btn is-primary"
                        onClick={() => {
                          setSettingsOpen(false);
                          pwa.openInstallModal();
                        }}
                      >
                        <Download size={14} />
                        <span>نصب برنامه</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="folder-mini-btn"
                      disabled={pwa.checkingUpdate}
                      onClick={() => void handleManualUpdateCheck()}
                    >
                      {pwa.checkingUpdate ? <Loader2 size={14} className="pwa-spin" /> : <RefreshCw size={14} />}
                      <span>{pwa.updateAvailable ? "مشاهدهٔ به‌روزرسانی" : pwa.checkingUpdate ? "در حال بررسی..." : "بررسی به‌روزرسانی"}</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="settings-footer">
            <button type="button" className="settings-done" onClick={() => setSettingsOpen(false)}>تأیید و بستن</button>
          </div>
        </section>
      </div>}

      {editingClip && (
        <VoiceEditorModal
          clip={editingClip}
          onClose={() => setEditingClip(null)}
          onSave={handleSaveEditedClip}
        />
      )}

      <PwaInstallModal
        open={pwa.installModalOpen}
        isInstalled={pwa.isInstalled}
        canPromptInstall={pwa.canPromptInstall}
        installing={pwa.installing}
        platform={pwa.platform}
        onInstall={handlePwaInstall}
        onClose={() => pwa.closeInstallModal(true)}
      />

      <PwaUpdateModal
        open={pwa.updateModalOpen}
        appVersion={pwa.appVersion}
        incomingVersion={pwa.incomingVersion}
        updating={pwa.updating}
        isRecordingActive={mode !== "ready"}
        onApplyUpdate={pwa.applyUpdate}
        onClose={pwa.closeUpdateModal}
      />

      {shareClip && <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setShareClip(null); }} role="presentation"><section className="share-modal" role="dialog" aria-modal="true" aria-labelledby="share-title">
        <div className="modal-top"><span className="modal-icon"><Share2 size={19} /></span><button className="modal-close" onClick={() => setShareClip(null)} aria-label="بستن گزینه‌های اشتراک‌گذاری"><X size={20} /></button></div>
        <p className="eyebrow muted-eyebrow">آمادهٔ ارسال</p><h2 id="share-title">ضبطتان را به اشتراک بگذارید</h2><p className="modal-description"><strong>{shareClip.title}</strong><br />برای فرستادن فایل واقعی، این دکمه را بزنید و در منوی دستگاه واتساپ را انتخاب کنید.</p>
        <button className="primary-share" onClick={() => void shareFileOrDownload(shareClip)}><Share2 size={17} /> اشتراک‌گذاری فایل صوتی</button>
        <button className="download-share" onClick={() => download(shareClip)}><Download size={16} /> دانلود برای پیوست دستی</button>
        <div className="share-grid">
          <button className="share-option whatsapp" title="فایل صوتی را از منوی اشتراک‌گذاری دستگاه به واتساپ بفرستید" onClick={() => void shareFileOrDownload(shareClip)}><span>W</span><b>واتساپ</b><small>ارسال فایل صوتی</small></button>
          <a className="share-option telegram" href={links.telegram} target="_blank" rel="noreferrer" onClick={() => setShareClip(null)}><span><Upload size={19} /></span><b>تلگرام</b><small>پیام متنی</small></a>
          <a className="share-option bale" href={links.bale} target="_blank" rel="noreferrer" onClick={() => setShareClip(null)}><span>ب</span><b>بله</b><small>باز کردن برنامه</small></a>
          <button className="share-option copy-option" onClick={() => void copyNote()}><span><Copy size={18} /></span><b>کپی متن</b><small>پیوست فایل</small></button>
        </div>
        <div className="share-footnote"><CircleHelp size={15} /> پیوندهای پیام‌رسان فقط متن می‌فرستند؛ فایل را از منوی اشتراک‌گذاری دستگاه بفرستید یا پس از دانلود، خودتان به گفتگو پیوست کنید. برای دستگاه‌های نزدیک اندروید، «Quick Share» را از همان منو انتخاب کنید.</div>
      </section></div>}
    </div>
  );
}
