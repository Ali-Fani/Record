import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AudioLines, Check, ChevronDown, CircleHelp, Copy, Download, FileAudio2,
  Headphones, Mic, Pause, Play, Radio, Share2, Smartphone, Square, Waves,
  Settings2, Trash2, Upload, X,
} from "lucide-react";
import { toast } from "sonner";
import { appendLevelSample, calculateRms, HISTOGRAM_SAMPLE_COUNT, HISTOGRAM_SAMPLE_INTERVAL_MS } from "@/lib/audio-levels";

type Clip = { id: string; title: string; createdAt: number; duration: number; mime: string; blob: Blob };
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
function makeName(clip: Clip) { return `${clip.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "").trim().replace(/\s+/g, "-") || "یادداشت-صوتی"}.${clip.mime.includes("mp4") ? "m4a" : "webm"}`; }

export default function Home() {
  const [mode, setMode] = useState<Mode>("ready");
  const [seconds, setSeconds] = useState(0);
  const [clips, setClips] = useState<Clip[]>([]);
  const [playing, setPlaying] = useState<string | null>(null);
  const [installEvent, setInstallEvent] = useState<any>(null);
  const [shareClip, setShareClip] = useState<Clip | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [isInstalled, setIsInstalled] = useState(false);
  const [noiseReduction, setNoiseReduction] = useState(true);
  const [echoCancellation, setEchoCancellation] = useState(true);
  const [supportedAudioFilters, setSupportedAudioFilters] = useState({ noiseSuppression: true, echoCancellation: true });
  const [liveGraphAvailable, setLiveGraphAvailable] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const audioSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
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
    const supported = navigator.mediaDevices?.getSupportedConstraints?.();
    setSupportedAudioFilters({ noiseSuppression: supported?.noiseSuppression ?? false, echoCancellation: supported?.echoCancellation ?? false });
    const onInstall = (event: Event) => { event.preventDefault(); setInstallEvent(event); };
    const onInstalled = () => { setIsInstalled(true); setInstallEvent(null); toast.success("ویس‌نوت به صفحهٔ اصلی اضافه شد"); };
    window.addEventListener("beforeinstallprompt", onInstall);
    window.addEventListener("appinstalled", onInstalled);
    setIsInstalled(window.matchMedia("(display-mode: standalone)").matches || (navigator as any).standalone === true);
    return () => {
      window.removeEventListener("beforeinstallprompt", onInstall);
      window.removeEventListener("appinstalled", onInstalled);
      if (animationFrameRef.current !== null) window.cancelAnimationFrame(animationFrameRef.current);
      audioSourceRef.current?.disconnect();
      if (audioContextRef.current && audioContextRef.current.state !== "closed") void audioContextRef.current.close();
      recorder.current?.stop();
      stream.current?.getTracks().forEach((track) => track.stop());
      objectUrls.current.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [refresh]);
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
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, bounds.width, bounds.height);
    const bars = HISTOGRAM_SAMPLE_COUNT;
    const gap = bounds.width < 400 ? 2 : 4;
    const barWidth = Math.max(1, (bounds.width - gap * (bars - 1)) / bars);
    const colors = ["#40c7a4", "#70cdb5", "#a79bff", "#ff987b", "#ffc94f"];
    const visibleLevels = levels?.slice(-bars) ?? null;
    const firstLevelIndex = visibleLevels ? bars - visibleLevels.length : 0;
    for (let i = 0; i < bars; i++) {
      const levelIndex = i - firstLevelIndex;
      const hasLevel = visibleLevels !== null && levelIndex >= 0;
      const level = hasLevel ? visibleLevels[levelIndex] : levels ? 0 : 0.08 + Math.abs(Math.sin(i * 0.58)) * 0.16;
      const height = Math.max(levels ? 2 : 4, Math.min(bounds.height * 0.86, 3 + level * bounds.height * 1.25));
      const y = (bounds.height - height) / 2;
      context.fillStyle = colors[Math.floor((i / bars) * colors.length)];
      context.globalAlpha = levels ? hasLevel ? 0.68 + Math.min(level * 0.3, 0.3) : 0.12 : 0.72;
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
  }, [mode, drawLevelHistogram]);

  const changeAudioFilter = async (filter: "noiseSuppression" | "echoCancellation", enabled: boolean) => {
    const supported = filter === "noiseSuppression" ? supportedAudioFilters.noiseSuppression : supportedAudioFilters.echoCancellation;
    if (!supported) return;
    const track = stream.current?.getAudioTracks()[0];
    if (track) {
      try {
        const nextNoiseReduction = filter === "noiseSuppression" ? enabled : noiseReduction;
        const nextEchoCancellation = filter === "echoCancellation" ? enabled : echoCancellation;
        await track.applyConstraints({ noiseSuppression: nextNoiseReduction, echoCancellation: nextEchoCancellation });
      } catch {
        toast.error("مرورگر اجازهٔ تغییر این فیلتر را در حین ضبط نمی‌دهد. تنظیم را پیش از ضبط تغییر دهید.");
        return;
      }
    }
    if (filter === "noiseSuppression") setNoiseReduction(enabled);
    else setEchoCancellation(enabled);
  };

  const start = async () => {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      toast.error("این مرورگر از ضبط صدا پشتیبانی نمی‌کند. نسخهٔ جدید Chrome یا Safari را امتحان کنید."); return;
    }
    let acquiredStream: MediaStream | null = null;
    try {
      const micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation, noiseSuppression: noiseReduction } });
      acquiredStream = micStream;
      stream.current = micStream;
      let visualContext: AudioContext | null = null;
      let visualSource: MediaStreamAudioSourceNode | null = null;
      try {
        const AudioContextConstructor = window.AudioContext;
        if (!AudioContextConstructor) throw new Error("Audio visualization is unavailable");
        visualContext = new AudioContextConstructor();
        const analyser = visualContext.createAnalyser();
        visualSource = visualContext.createMediaStreamSource(micStream);
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.72;
        visualSource.connect(analyser);
        await visualContext.resume();
        audioContextRef.current = visualContext;
        audioSourceRef.current = visualSource;
        analyserRef.current = analyser;
        setLiveGraphAvailable(true);
      } catch {
        analyserRef.current = null;
        audioSourceRef.current = null;
        setLiveGraphAvailable(false);
        visualSource?.disconnect();
        if (visualContext && visualContext.state !== "closed") void visualContext.close();
      }
      const mime = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus"].find((type) => MediaRecorder.isTypeSupported(type));
      const mediaRecorder = new MediaRecorder(micStream, mime ? { mimeType: mime } : undefined);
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
        audioSourceRef.current?.disconnect();
        audioSourceRef.current = null;
        if (audioContextRef.current && audioContextRef.current.state !== "closed") void audioContextRef.current.close();
        audioContextRef.current = null;
        micStream.getTracks().forEach((track) => track.stop());
        stream.current = null;
        const blob = new Blob(chunks.current, { type: mediaRecorder.mimeType || "audio/webm" });
        if (!blob.size) { toast.error("صدایی ضبط نشد. دوباره تلاش کنید."); return; }
        const createdAt = Date.now();
        const clip: Clip = { id: crypto.randomUUID(), title: `یادداشت صوتی ${new Date(createdAt).toLocaleTimeString("fa-IR", { hour: "2-digit", minute: "2-digit" })}`, createdAt, duration: finalDuration.current, mime: blob.type, blob };
        try { await saveClip(clip); await refresh(); toast.success("ضبط روی همین دستگاه ذخیره شد"); }
        catch { setClips((current) => [clip, ...current]); toast.warning("فعلاً فقط برای این نشست نگه داشته شد؛ برای داشتن نسخهٔ ماندگار، آن را دانلود کنید."); }
        setMode("ready");
      };
      mediaRecorder.start(250);
      setMode("recording");
    } catch (error) {
      if (animationFrameRef.current !== null) window.cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
      analyserRef.current = null;
      audioSourceRef.current?.disconnect();
      audioSourceRef.current = null;
      if (audioContextRef.current && audioContextRef.current.state !== "closed") void audioContextRef.current.close();
      audioContextRef.current = null;
      acquiredStream?.getTracks().forEach((track) => track.stop());
      stream.current = null;
      const err = error as DOMException;
      toast.error(err.name === "NotAllowedError" ? "دسترسی به میکروفون مسدود شده است. از تنظیمات مرورگر اجازه دهید و دوباره تلاش کنید." : "میکروفون شروع نشد. بررسی کنید برنامهٔ دیگری از آن استفاده نکند.");
    }
  };
  const pause = () => {
    if (mode === "recording" && recorder.current?.state === "recording") {
      elapsedBeforePause.current += Math.floor((Date.now() - startedAt.current) / 1000);
      recorder.current.pause(); setMode("paused"); setSeconds(elapsedBeforePause.current);
    } else if (mode === "paused" && recorder.current?.state === "paused") {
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
  const play = (clip: Clip) => {
    if (playing === clip.id) { audioRef.current?.pause(); setPlaying(null); return; }
    if (!audioRef.current) return;
    audioRef.current.src = urlFor(clip); audioRef.current.play().then(() => setPlaying(clip.id)).catch(() => toast.error("پخش این ضبط ممکن نیست."));
  };
  const tryShareAudioFile = async (clip: Clip) => {
    const file = new File([clip.blob], makeName(clip), { type: clip.mime || "audio/webm" });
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
  const install = async () => {
    if (!installEvent) return;
    await installEvent.prompt();
    const choice = await installEvent.userChoice;
    if (choice?.outcome === "accepted") setInstallEvent(null);
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#top" aria-label="صفحهٔ اصلی ویس‌نوت"><span className="brand-mark"><AudioLines size={21} strokeWidth={2.2} /></span><span>ویس<span className="brand-light">‌نوت</span></span></a>
        <div className="top-actions">
          {installEvent && <button className="install-button" onClick={() => void install()}><Smartphone size={15} /> نصب برنامه</button>}
          {isInstalled && <span className="installed-pill"><Check size={13} /> نصب‌شده</span>}
          <button className="help-button settings-trigger" title="تنظیمات ضبط" aria-label="باز کردن تنظیمات ضبط" onClick={() => setSettingsOpen(true)}><Settings2 size={19} /></button>
          <button className="help-button" title="ضبط‌ها روی دستگاه شما می‌مانند" aria-label="اطلاعات حریم خصوصی" onClick={() => toast("ضبط‌های شما روی همین دستگاه می‌مانند. چیزی بارگذاری نمی‌شود مگر اینکه خودتان گزینهٔ اشتراک‌گذاری را انتخاب کنید.")}><CircleHelp size={19} /></button>
        </div>
      </header>

      <main id="top" className="main-content">
        <section className="recorder-section" aria-label="ضبط‌صوت">
          <div className="eyebrow"><span className={`status-dot ${mode === "recording" ? "is-live" : ""}`} />{mode === "recording" ? "صدات داره ضبط می‌شه!" : mode === "paused" ? "یه مکث کوچولو" : "استودیوی کوچولوی تو"}</div>
          <h1>{mode === "recording" ? "صدات داره می‌درخشه!" : mode === "paused" ? "یه نفس تازه کن!" : "یه خاطره بساز!"}</h1>
          <p className="lede">حرف بزن، بخند، آواز بخون؛ صدات همین‌جا پیش خودت می‌مونه.</p>

          <div className={`recorder-card ${mode === "recording" ? "recording-card" : ""}`}>
            <div className="timer-row"><span className="timer-label">{mode === "ready" ? "آماده‌ای؟" : mode === "paused" ? "استراحت کوتاه" : "داریم ضبط می‌کنیم"}</span><span className="timer">{timeLabel(seconds)}</span></div>
            <div className={`waveform ${mode === "recording" ? "wave-active" : ""} ${mode === "paused" ? "wave-paused" : ""}`} role="img" aria-label={mode === "recording" ? liveGraphAvailable ? "نمودار میله‌ای بلندی صدای چند ثانیهٔ اخیر" : "ضبط در حال انجام است؛ نمایش زنده در این مرورگر در دسترس نیست" : mode === "paused" ? "نمودار شدت صدا هنگام مکث ثابت است" : "پیش‌نمایش نمودار؛ پس از شروع ضبط شدت صدا نمایش داده می‌شود"}>
              <canvas className="waveform-canvas" ref={waveCanvasRef} aria-hidden="true" />
            </div>
            <div className="record-controls">
              {mode === "ready" ? <button className="record-button" onClick={() => void start()} aria-label="شروع ضبط"><span><Mic size={26} fill="currentColor" /></span></button> : <>
                <button className="secondary-control" onClick={pause} aria-label={mode === "paused" ? "ادامهٔ ضبط" : "مکث ضبط"}>{mode === "paused" ? <Play size={20} fill="currentColor" /> : <Pause size={20} fill="currentColor" />}</button>
                <button className="record-button stop-record" onClick={stop} aria-label="پایان و ذخیرهٔ ضبط"><span><Square size={20} fill="currentColor" /></span></button>
                <span className="control-spacer" />
              </>}
            </div>
            <p className="record-hint">{mode === "ready" ? "با شروع ضبط، میله‌ها بلندی صدات رو نشون می‌دن!" : mode === "paused" ? "نمودار ثابت می‌مونه؛ هر وقت خواستی ادامه بده" : liveGraphAvailable ? "هر میله میانگین بلندی صدا در ۰٫۱۵ ثانیه است؛ حدود ۱۱ ثانیهٔ اخیر دیده می‌شود." : "ضبط فعاله؛ نمایش زنده در این مرورگر پشتیبانی نمی‌شه."}</p>
          </div>
          <div className="privacy-note"><span className="privacy-lock">●</span> خصوصی به‌صورت پیش‌فرض <span className="privacy-divider">·</span> هیچ فایلی خودکار بارگذاری نمی‌شود</div>
        </section>

        <section className="library-section" aria-label="ضبط‌های ذخیره‌شدهٔ شما">
          <div className="section-heading"><div><div className="eyebrow muted-eyebrow">روی همین دستگاه</div><h2>ضبط‌های شما <span className="count">{clips.length}</span></h2></div><span className="local-badge"><Smartphone size={13} /> حافظهٔ محلی</span></div>
          {clips.length === 0 ? <div className="empty-state"><span className="empty-icon"><Headphones size={22} /></span><div><strong>ضبط‌های شما اینجا نمایش داده می‌شوند</strong><p>چیزی را که می‌خواهید به خاطر بسپارید ضبط کنید و هر وقت خواستید به اشتراک بگذارید.</p></div></div> : <div className="clip-list">{clips.map((clip) => <article className="clip-row" key={clip.id}>
            <button className={`play-button ${playing === clip.id ? "is-playing" : ""}`} aria-label={playing === clip.id ? "مکث پخش" : `پخش ${clip.title}`} onClick={() => play(clip)}>{playing === clip.id ? <Pause size={17} fill="currentColor" /> : <Play size={17} fill="currentColor" />}</button>
            <div className="clip-info"><strong>{clip.title}</strong><span>{dateLabel(clip.createdAt)} <i>·</i> {timeLabel(clip.duration)}</span></div>
            <div className="clip-actions"><button onClick={() => void shareNative(clip)} aria-label={`اشتراک‌گذاری ${clip.title}`} title="اشتراک‌گذاری ضبط"><Share2 size={17} /></button><button onClick={() => download(clip)} aria-label={`دانلود ${clip.title}`} title="دانلود فایل صوتی"><Download size={17} /></button><button className="delete-action" onClick={() => void remove(clip)} aria-label={`حذف ${clip.title}`} title="حذف ضبط"><Trash2 size={16} /></button></div>
          </article>)}</div>}
          <div className="library-footer"><span><FileAudio2 size={14} /> در این مرورگر و روی همین دستگاه ذخیره شده</span><span>برای تهیهٔ نسخهٔ پشتیبان دانلود کنید</span></div>
        </section>
        <section className="share-tip"><span className="share-tip-icon"><Radio size={18} /></span><div><strong>به روش دلخواهتان بفرستید</strong><p>از منوی اشتراک‌گذاری گوشی فایل صوتی را بفرستید؛ یا آن را دانلود و در گفتگوی دلخواهتان پیوست کنید.</p></div><ChevronDown className="share-tip-arrow" size={17} /></section>
      </main>

      <footer className="footer"><span>یادداشت صوتی، فقط برای شما</span><span>برای نگه‌داشتن · آسان برای فرستادن</span></footer>
      <audio ref={audioRef} onEnded={() => setPlaying(null)} onPause={() => setPlaying(null)} hidden />

      {settingsOpen && <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setSettingsOpen(false); }} role="presentation">
        <section className="share-modal settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" aria-describedby="settings-description" onKeyDown={(e) => { if (e.key === "Escape") setSettingsOpen(false); }}>
          <div className="modal-top"><span className="modal-icon"><Settings2 size={19} /></span><button className="modal-close" autoFocus onClick={() => setSettingsOpen(false)} aria-label="بستن تنظیمات"><X size={20} /></button></div>
          <p className="eyebrow muted-eyebrow">تنظیمات</p><h2 id="settings-title">تنظیمات ضبط</h2>
          <p className="modal-description" id="settings-description">فیلترهای میکروفون را برای صدای ضبط‌شده تنظیم کنید. در صورت پشتیبانی، تغییرها هنگام ضبط هم اعمال می‌شوند.</p>
          <div className="audio-filters settings-filters" aria-label="فیلترهای میکروفون">
            <div className="filters-heading"><span><Waves size={15} /> فیلترهای میکروفون</span><small>پردازش داخلی مرورگر</small></div>
            <div className="filter-controls">
              <button type="button" role="switch" aria-checked={noiseReduction} disabled={!supportedAudioFilters.noiseSuppression} className={`filter-toggle ${noiseReduction ? "filter-on" : ""}`} onClick={() => void changeAudioFilter("noiseSuppression", !noiseReduction)}>
                <span className="filter-switch" aria-hidden="true"><i /></span><span className="filter-copy"><strong>کاهش نویز پس‌زمینه</strong><small>{supportedAudioFilters.noiseSuppression ? "صدای محیط کمتر شنیده شود" : "در این مرورگر پشتیبانی نمی‌شود"}</small></span>
              </button>
              <button type="button" role="switch" aria-checked={echoCancellation} disabled={!supportedAudioFilters.echoCancellation} className={`filter-toggle ${echoCancellation ? "filter-on" : ""}`} onClick={() => void changeAudioFilter("echoCancellation", !echoCancellation)}>
                <span className="filter-switch" aria-hidden="true"><i /></span><span className="filter-copy"><strong>کاهش پژواک</strong><small>{supportedAudioFilters.echoCancellation ? "بازگشت صدا از بلندگو کمتر شود" : "در این مرورگر پشتیبانی نمی‌شود"}</small></span>
              </button>
            </div>
            <p className="filter-note">اثر فیلترها به میکروفون و مرورگر بستگی دارد؛ این‌ها جایگزین حذف نویز حرفه‌ای نیستند.</p>
          </div>
          <button className="settings-done" onClick={() => setSettingsOpen(false)}>انجام شد</button>
        </section>
      </div>}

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
