import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  CopyPlus,
  Flame,
  Megaphone,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Volume2,
  Wand2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { toast } from "sonner";
import {
  computeWaveformEnvelope,
  decodeClipToMonoPcm,
  detectTrimSilenceRange,
  encodePcmToVoiceBlob,
  hasActiveVoiceFilters,
  linearToPerceptualLevel,
  measureLoudnessStats,
  MIN_TRIM_DURATION_SEC,
  renderEditedVoicePcm,
  VOICE_FILTER_PRESETS,
  type AudioLoudnessStats,
  type DecodedClipAudio,
  type FilterLevel,
  type VoiceFilterPresetId,
  type VoiceFilterSettings,
} from "@/lib/audio-editor";

export interface EditableClip {
  id: string;
  title: string;
  createdAt: number;
  duration: number;
  mime: string;
  blob: Blob;
  savedFileName?: string;
}

export interface EditedClipResult {
  title: string;
  duration: number;
  mime: string;
  blob: Blob;
  mode: "copy" | "replace";
}

interface VoiceEditorModalProps {
  clip: EditableClip;
  onClose: () => void;
  onSave: (result: EditedClipResult) => Promise<void>;
}

function formatPreciseTime(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const tenths = Math.floor((safe - Math.floor(safe)) * 10);
  const two = new Intl.NumberFormat("fa-IR", { minimumIntegerDigits: 2, useGrouping: false });
  const one = new Intl.NumberFormat("fa-IR", { useGrouping: false });
  return `${two.format(mins)}:${two.format(secs)}.${one.format(tenths)}`;
}

function formatDbStat(db: number): string {
  if (!Number.isFinite(db) || db <= -60) return "-∞ dB";
  const rounded = Math.round(db * 10) / 10;
  const fa = new Intl.NumberFormat("fa-IR", { maximumFractionDigits: 1, useGrouping: false }).format(Math.abs(rounded));
  return `${rounded < 0 ? "-" : ""}${fa} dB`;
}

function formatShortTick(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const tenths = Math.floor((safe - Math.floor(safe)) * 10);
  const two = new Intl.NumberFormat("fa-IR", { minimumIntegerDigits: 2, useGrouping: false });
  const one = new Intl.NumberFormat("fa-IR", { useGrouping: false });
  if (mins === 0 && safe < 10) return `${two.format(secs)}.${one.format(tenths)}`;
  return `${two.format(mins)}:${two.format(secs)}`;
}

function formatDbLabel(db: number): string {
  if (Math.abs(db) < 0.5) return "عادی";
  const fa = new Intl.NumberFormat("fa-IR", { useGrouping: false }).format(Math.abs(Math.round(db)));
  return db > 0 ? `+${fa} dB` : `-${fa} dB`;
}

const PRESET_CARDS: Array<{
  id: Exclude<VoiceFilterPresetId, "custom">;
  label: string;
  hint: string;
  icon: "natural" | "clear" | "podcast" | "loud" | "warm";
}> = [
  { id: "natural", label: "طبیعی", hint: "بدون فیلتر", icon: "natural" },
  { id: "clear", label: "واضح و شفاف", hint: "عالی برای ویس", icon: "clear" },
  { id: "podcast", label: "پادکستی", hint: "گرم و حرفه‌ای", icon: "podcast" },
  { id: "loud", label: "بلند و رسا", hint: "تقویت صدای آرام", icon: "loud" },
  { id: "warm", label: "نرم و آرام", hint: "ملایم و دلنشین", icon: "warm" },
];

export default function VoiceEditorModal({ clip, onClose, onSave }: VoiceEditorModalProps) {
  const [title, setTitle] = useState(clip.title);
  const [decoded, setDecoded] = useState<DecodedClipAudio | null>(null);
  const [decodeError, setDecodeError] = useState<string | null>(null);
  const [startSec, setStartSec] = useState(0);
  const [endSec, setEndSec] = useState(Math.max(clip.duration, MIN_TRIM_DURATION_SEC));
  const [filters, setFilters] = useState<VoiceFilterSettings>(VOICE_FILTER_PRESETS.natural);
  const [processedSamples, setProcessedSamples] = useState<Float32Array | null>(null);
  const [zoomToSelection, setZoomToSelection] = useState(false);
  const [showFineTune, setShowFineTune] = useState(false);
  const [previewOriginal, setPreviewOriginal] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playheadSec, setPlayheadSec] = useState<number | null>(null);
  const [savingMode, setSavingMode] = useState<"copy" | "replace" | null>(null);
  const [canvasResizeTick, setCanvasResizeTick] = useState(0);

  const trackRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragHandleRef = useRef<"start" | "end" | null>(null);
  const previewCtxRef = useRef<AudioContext | null>(null);
  const previewSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const previewRafRef = useRef<number | null>(null);

  const stopPreview = useCallback(() => {
    if (previewRafRef.current !== null) {
      window.cancelAnimationFrame(previewRafRef.current);
      previewRafRef.current = null;
    }
    try {
      previewSourceRef.current?.stop();
    } catch {
      // Ignore already-stopped source
    }
    try {
      previewSourceRef.current?.disconnect();
    } catch {
      // Ignore
    }
    previewSourceRef.current = null;
    if (previewCtxRef.current && previewCtxRef.current.state !== "closed") {
      void previewCtxRef.current.close();
    }
    previewCtxRef.current = null;
    setIsPlaying(false);
    setPlayheadSec(null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setDecodeError(null);
    setDecoded(null);
    void decodeClipToMonoPcm(clip.blob)
      .then((result) => {
        if (cancelled) return;
        setDecoded(result);
        setStartSec(0);
        setEndSec(result.duration);
      })
      .catch(() => {
        if (!cancelled) {
          setDecodeError("خواندن شکل موج این فایل ممکن نشد؛ همچنان می‌توانید نام آن را تغییر دهید.");
        }
      });
    return () => {
      cancelled = true;
      stopPreview();
    };
  }, [clip.blob, stopPreview]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        stopPreview();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, stopPreview]);

  const duration = decoded?.duration ?? Math.max(clip.duration, MIN_TRIM_DURATION_SEC);
  const selectedDuration = Math.max(0, endSec - startSec);
  const filtersActive = useMemo(() => hasActiveVoiceFilters(filters), [filters]);
  const hasAudioEdits = useMemo(() => {
    if (!decoded) return false;
    const trimmed = startSec > 0.05 || endSec < decoded.duration - 0.05;
    return trimmed || filtersActive;
  }, [decoded, startSec, endSec, filtersActive]);

  // Live-render the filtered waveform whenever any filter/preset changes so small tweaks are immediately visible!
  useEffect(() => {
    if (!decoded) {
      setProcessedSamples(null);
      return;
    }
    if (!filtersActive) {
      setProcessedSamples(decoded.samples);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void renderEditedVoicePcm(decoded.samples, decoded.sampleRate, {
        startSec: 0,
        endSec: decoded.duration,
        filters,
        fadeMs: 0,
      })
        .then((rendered) => {
          if (!cancelled) setProcessedSamples(rendered);
        })
        .catch(() => {
          if (!cancelled) setProcessedSamples(decoded.samples);
        });
    }, 55);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [decoded, filters, filtersActive]);

  // Redraw cleanly if the modal/window resizes
  useEffect(() => {
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setCanvasResizeTick((n) => n + 1));
    observer.observe(track);
    return () => observer.disconnect();
  }, [decoded]);

  // Visible viewport window (full clip vs zoomed into trimmed selection with breathing room)
  const { viewStartSec, viewEndSec } = useMemo(() => {
    if (!zoomToSelection || !decoded) {
      return { viewStartSec: 0, viewEndSec: duration };
    }
    const margin = Math.max(0.18, selectedDuration * 0.14);
    const vStart = Math.max(0, startSec - margin);
    const vEnd = Math.min(decoded.duration, endSec + margin);
    return vEnd - vStart > 0.1 ? { viewStartSec: vStart, viewEndSec: vEnd } : { viewStartSec: 0, viewEndSec: duration };
  }, [zoomToSelection, decoded, duration, startSec, endSec, selectedDuration]);

  const viewSpanSec = Math.max(0.05, viewEndSec - viewStartSec);

  // Measure live peak/RMS stats of the selected region (original vs filtered)
  const loudnessStats = useMemo<AudioLoudnessStats | null>(() => {
    if (!decoded) return null;
    const active = previewOriginal ? decoded.samples : (processedSamples ?? decoded.samples);
    const sIdx = Math.max(0, Math.floor(startSec * decoded.sampleRate));
    const eIdx = Math.max(sIdx + 1, Math.min(active.length, Math.ceil(endSec * decoded.sampleRate)));
    return measureLoudnessStats(active.subarray(sIdx, eIdx));
  }, [decoded, processedSamples, previewOriginal, startSec, endSec]);

  // Draw high-resolution dual-layer (Peak + RMS) studio waveform with dB guides, time ruler, and original ghost overlay
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || !decoded || duration <= 0) return;

    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;

    const dpr = window.devicePixelRatio || 1;
    const pw = Math.round(bounds.width * dpr);
    const ph = Math.round(bounds.height * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    const w = bounds.width;
    const h = bounds.height;
    const rulerHeight = 20;
    const waveTop = rulerHeight + 2;
    const waveHeight = Math.max(24, h - waveTop - 4);
    const midY = waveTop + waveHeight / 2;
    const maxHalfH = waveHeight * 0.47;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const isDark = document.documentElement.classList.contains("dark");

    // 1. Top timeline ruler + vertical grid ticks
    ctx.fillStyle = isDark ? "rgba(255, 255, 255, 0.03)" : "rgba(45, 54, 84, 0.035)";
    ctx.fillRect(0, 0, w, rulerHeight);
    ctx.strokeStyle = isDark ? "rgba(130, 145, 190, 0.14)" : "rgba(84, 92, 128, 0.12)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, rulerHeight);
    ctx.lineTo(w, rulerHeight);
    ctx.stroke();

    const tickCount = w > 640 ? 8 : w > 400 ? 6 : 4;
    ctx.font = `600 9.5px Vazirmatn, system-ui, sans-serif`;
    ctx.textBaseline = "middle";
    for (let t = 0; t <= tickCount; t++) {
      const ratio = t / tickCount;
      const x = ratio * w;
      const sec = viewStartSec + ratio * viewSpanSec;
      ctx.strokeStyle = isDark ? "rgba(130, 145, 190, 0.1)" : "rgba(84, 92, 128, 0.09)";
      ctx.beginPath();
      ctx.moveTo(x, rulerHeight);
      ctx.lineTo(x, h);
      ctx.stroke();

      ctx.fillStyle = isDark ? "rgba(176, 186, 218, 0.72)" : "rgba(92, 99, 130, 0.78)";
      ctx.textAlign = t === 0 ? "left" : t === tickCount ? "right" : "center";
      const labelX = t === 0 ? 6 : t === tickCount ? w - 6 : x;
      ctx.fillText(formatShortTick(sec), labelX, rulerHeight / 2 + 0.5);
    }

    // 2. Horizontal dB reference guides (-6 dB, -18 dB, center axis)
    const dbGuides = [-6, -18];
    for (const db of dbGuides) {
      const lvl = linearToPerceptualLevel(Math.pow(10, db / 20));
      const dy = lvl * maxHalfH;
      ctx.strokeStyle = isDark ? "rgba(130, 145, 190, 0.11)" : "rgba(84, 92, 128, 0.1)";
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(0, midY - dy);
      ctx.lineTo(w, midY - dy);
      ctx.moveTo(0, midY + dy);
      ctx.lineTo(w, midY + dy);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = isDark ? "rgba(155, 166, 200, 0.48)" : "rgba(104, 112, 142, 0.52)";
      ctx.textAlign = "left";
      ctx.fillText(`${db}dB`, 6, midY - dy + 8);
    }

    // Center zero line
    ctx.strokeStyle = isDark ? "rgba(155, 166, 200, 0.22)" : "rgba(92, 99, 130, 0.18)";
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(w, midY);
    ctx.stroke();

    // 3. Compute pixel-aligned high-res envelopes
    const columns = Math.max(96, Math.min(480, Math.floor(w / 2.2)));
    const activeSamples = previewOriginal ? decoded.samples : (processedSamples ?? decoded.samples);
    const activeEnv = computeWaveformEnvelope(activeSamples, decoded.sampleRate, columns, viewStartSec, viewEndSec);
    const showGhost = filtersActive && !previewOriginal && processedSamples !== null;
    const origEnv = showGhost
      ? computeWaveformEnvelope(decoded.samples, decoded.sampleRate, columns, viewStartSec, viewEndSec)
      : null;

    const colStep = w / columns;
    const barW = Math.max(1.2, colStep * 0.72);

    // 4. Optional ghost outline of the original unedited audio behind the processed waveform
    if (origEnv) {
      ctx.fillStyle = isDark ? "rgba(255, 255, 255, 0.14)" : "rgba(70, 78, 112, 0.14)";
      for (let i = 0; i < columns; i++) {
        const colSec = viewStartSec + ((i + 0.5) / columns) * viewSpanSec;
        if (colSec < startSec || colSec > endSec) continue;
        const pLvl = linearToPerceptualLevel(origEnv.peaks[i]);
        if (pLvl <= 0.01) continue;
        const halfH = Math.max(1.5, pLvl * maxHalfH);
        const x = i * colStep + (colStep - barW) / 2;
        ctx.fillRect(x, midY - halfH, barW, halfH * 2);
      }
    }

    // 5. Restrained studio dual-layer colors (no neon rainbow gradient)
    const peakFill = isDark ? "rgba(56, 190, 145, 0.34)" : "rgba(29, 122, 91, 0.28)";
    const rmsFill = isDark ? "#38be91" : "#1d7a5b";
    const hotCap = isDark ? "#e85447" : "#d9483b";

    const mutedPeak = isDark ? "rgba(111, 115, 126, 0.24)" : "rgba(139, 135, 127, 0.24)";
    const mutedRms = isDark ? "rgba(111, 115, 126, 0.45)" : "rgba(139, 135, 127, 0.42)";

    for (let i = 0; i < columns; i++) {
      const colSec = viewStartSec + ((i + 0.5) / columns) * viewSpanSec;
      const inside = colSec >= startSec && colSec <= endSec;

      const peakLvl = linearToPerceptualLevel(activeEnv.peaks[i]);
      const rmsLvl = linearToPerceptualLevel(activeEnv.rms[i]);
      const peakHalf = Math.max(1.2, peakLvl * maxHalfH);
      const rmsHalf = Math.max(0.8, Math.min(peakHalf, rmsLvl * maxHalfH));
      const x = i * colStep + (colStep - barW) / 2;

      // Outer Peak envelope
      ctx.fillStyle = inside ? peakFill : mutedPeak;
      ctx.beginPath();
      ctx.roundRect(x, midY - peakHalf, barW, peakHalf * 2, barW / 2);
      ctx.fill();

      // Inner bright RMS energy core
      if (rmsLvl > 0.015) {
        ctx.fillStyle = inside ? rmsFill : mutedRms;
        ctx.beginPath();
        ctx.roundRect(x, midY - rmsHalf, barW, rmsHalf * 2, barW / 2);
        ctx.fill();
      }

      // Hardware red peak cap when signal gets near 0 dBFS
      if (inside && activeEnv.peaks[i] > 0.9) {
        ctx.fillStyle = hotCap;
        ctx.fillRect(x, midY - peakHalf, barW, 2.5);
        ctx.fillRect(x, midY + peakHalf - 2.5, barW, 2.5);
      }
    }
  }, [
    decoded,
    processedSamples,
    filtersActive,
    previewOriginal,
    startSec,
    endSec,
    duration,
    viewStartSec,
    viewEndSec,
    viewSpanSec,
    canvasResizeTick,
  ]);

  const startPreview = async (offsetSec = startSec, bypassFilters = previewOriginal) => {
    if (!decoded) return;
    stopPreview();
    try {
      const activeFilters = bypassFilters ? VOICE_FILTER_PRESETS.natural : filters;
      const processed = await renderEditedVoicePcm(decoded.samples, decoded.sampleRate, {
        startSec,
        endSec,
        filters: activeFilters,
      });
      const ctx = new window.AudioContext();
      previewCtxRef.current = ctx;
      const buffer = ctx.createBuffer(1, processed.length, decoded.sampleRate);
      buffer.copyToChannel(new Float32Array(processed), 0);

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      previewSourceRef.current = source;

      const relativeOffset = Math.max(0, Math.min(processed.length / decoded.sampleRate - 0.05, offsetSec - startSec));
      const startedAtCtx = ctx.currentTime - relativeOffset;
      const clipDuration = processed.length / decoded.sampleRate;

      source.onended = () => {
        if (previewSourceRef.current === source) {
          stopPreview();
        }
      };

      await ctx.resume();
      source.start(0, relativeOffset);
      setIsPlaying(true);

      const tick = () => {
        if (!previewCtxRef.current || previewSourceRef.current !== source) return;
        const elapsed = previewCtxRef.current.currentTime - startedAtCtx;
        if (elapsed >= clipDuration) {
          stopPreview();
          return;
        }
        setPlayheadSec(startSec + elapsed);
        previewRafRef.current = window.requestAnimationFrame(tick);
      };
      previewRafRef.current = window.requestAnimationFrame(tick);
    } catch {
      stopPreview();
      toast.error("پخش پیش‌نمایش در این مرورگر ممکن نشد.");
    }
  };

  const togglePreview = () => {
    if (isPlaying) {
      stopPreview();
    } else {
      void startPreview(startSec, previewOriginal);
    }
  };

  const applyPreset = (presetId: Exclude<VoiceFilterPresetId, "custom">) => {
    stopPreview();
    setPreviewOriginal(false);
    setFilters({ ...VOICE_FILTER_PRESETS[presetId] });
  };

  const updateFilter = <K extends keyof VoiceFilterSettings>(key: K, value: VoiceFilterSettings[K]) => {
    stopPreview();
    setPreviewOriginal(false);
    setFilters((prev) => ({
      ...prev,
      [key]: value,
      preset: "custom",
    }));
  };

  const clientXToSeconds = useCallback(
    (clientX: number) => {
      const track = trackRef.current;
      if (!track || viewSpanSec <= 0) return 0;
      const rect = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return viewStartSec + ratio * viewSpanSec;
    },
    [viewStartSec, viewSpanSec]
  );

  const handlePointerDown = (handle: "start" | "end") => (event: React.PointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    stopPreview();
    dragHandleRef.current = handle;
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const active = dragHandleRef.current;
    if (!active || !decoded) return;
    const sec = clientXToSeconds(event.clientX);
    if (active === "start") {
      setStartSec(Math.max(0, Math.min(sec, endSec - MIN_TRIM_DURATION_SEC)));
    } else {
      setEndSec(Math.min(decoded.duration, Math.max(sec, startSec + MIN_TRIM_DURATION_SEC)));
    }
  };

  const handlePointerUp = () => {
    dragHandleRef.current = null;
  };

  const handleAutoTrimSilence = () => {
    if (!decoded) return;
    stopPreview();
    const range = detectTrimSilenceRange(decoded.samples, decoded.sampleRate);
    setStartSec(range.startSec);
    setEndSec(range.endSec);
    toast.success("سکوت ابتدا و انتهای ضبط برش خورد");
  };

  const handleReset = () => {
    if (!decoded) return;
    stopPreview();
    setStartSec(0);
    setEndSec(decoded.duration);
    setFilters(VOICE_FILTER_PRESETS.natural);
    setPreviewOriginal(false);
    setZoomToSelection(false);
  };

  const handleSave = async (mode: "copy" | "replace") => {
    if (savingMode) return;
    stopPreview();
    const cleanTitle = title.trim() || clip.title;
    setSavingMode(mode);
    try {
      if (!decoded || !hasAudioEdits) {
        await onSave({
          title: mode === "copy" && cleanTitle === clip.title ? `${cleanTitle} (ویرایش‌شده)` : cleanTitle,
          duration: clip.duration,
          mime: clip.mime,
          blob: clip.blob,
          mode,
        });
        onClose();
        return;
      }

      const processed = await renderEditedVoicePcm(decoded.samples, decoded.sampleRate, {
        startSec,
        endSec,
        filters,
      });
      const encodedBlob = await encodePcmToVoiceBlob(processed, decoded.sampleRate);
      const nextDuration = Math.max(1, Math.round(processed.length / decoded.sampleRate));

      await onSave({
        title: mode === "copy" && cleanTitle === clip.title ? `${cleanTitle} (ویرایش‌شده)` : cleanTitle,
        duration: nextDuration,
        mime: encodedBlob.type || "audio/ogg; codecs=opus",
        blob: encodedBlob,
        mode,
      });
      onClose();
    } catch {
      toast.error("ذخیرهٔ ویرایش ناموفق بود. دوباره تلاش کنید.");
    } finally {
      setSavingMode(null);
    }
  };

  const renderPresetIcon = (icon: "natural" | "clear" | "podcast" | "loud" | "warm") => {
    if (icon === "clear") return <Sparkles size={14} />;
    if (icon === "podcast") return <Mic size={14} />;
    if (icon === "loud") return <Megaphone size={14} />;
    if (icon === "warm") return <Flame size={14} />;
    return <Volume2 size={14} />;
  };

  const startPercent = Math.max(0, Math.min(100, ((startSec - viewStartSec) / viewSpanSec) * 100));
  const endPercent = Math.max(0, Math.min(100, ((endSec - viewStartSec) / viewSpanSec) * 100));
  const playheadPercent =
    playheadSec !== null ? Math.max(0, Math.min(100, ((playheadSec - viewStartSec) / viewSpanSec) * 100)) : null;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          stopPreview();
          onClose();
        }
      }}
      role="presentation"
    >
      <section className="studio-modal editor-modal" role="dialog" aria-modal="true" aria-labelledby="editor-title">
        <div className="editor-topbar">
          <div className="editor-topbar-brand">
            <span className="modal-icon editor-icon">
              <Scissors size={18} />
            </span>
            <div>
              <h2 id="editor-title">ویرایش صدا</h2>
              <p>برش، تقویت و خوش‌صداسازی محلی</p>
            </div>
          </div>

          <label className="editor-title-input-wrap" aria-label="نام یادداشت">
            <span>نام فایل</span>
            <input
              type="text"
              value={title}
              maxLength={60}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="عنوان یادداشت صوتی..."
            />
          </label>

          <button
            type="button"
            className="modal-close"
            onClick={() => {
              stopPreview();
              onClose();
            }}
            aria-label="بستن ویرایشگر صدا"
          >
            <X size={18} />
          </button>
        </div>

        <div className="editor-body">
          {decodeError ? (
            <div className="editor-error-box">{decodeError}</div>
          ) : !decoded ? (
            <div className="editor-loading-box">در حال خواندن شکل موج صدا...</div>
          ) : (
            <>
              <div className="editor-stage">
                <div className="editor-stage-meta">
                  <div className="editor-meter-chips">
                    {loudnessStats && (
                      <>
                        <span className="editor-meter-pill">
                          اوج صدا <b dir="ltr">{formatDbStat(loudnessStats.peakDb)}</b>
                        </span>
                        <span className="editor-meter-pill">
                          میانگین <b dir="ltr">{formatDbStat(loudnessStats.rmsDb)}</b>
                        </span>
                      </>
                    )}
                    {filtersActive && !previewOriginal && (
                      <span className="editor-meter-pill is-ghost-legend">
                        <i /> سایهٔ پس‌زمینه = صدای اصلی
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className={`editor-zoom-btn ${zoomToSelection ? "is-active" : ""}`}
                    onClick={() => setZoomToSelection((prev) => !prev)}
                    title={zoomToSelection ? "نمایش کل فایل" : "بزرگ‌نمایی روی بخش انتخاب‌شده"}
                  >
                    {zoomToSelection ? <ZoomOut size={14} /> : <ZoomIn size={14} />}
                    <span>{zoomToSelection ? "نمایش کامل" : "زوم روی برش"}</span>
                  </button>
                </div>

                <div className="editor-wave-outer">
                  <div
                    className="editor-wave-track"
                    ref={trackRef}
                    dir="ltr"
                    onClick={(e) => {
                      const sec = clientXToSeconds(e.clientX);
                      if (sec >= startSec && sec <= endSec) {
                        void startPreview(sec, previewOriginal);
                      }
                    }}
                  >
                    <canvas ref={canvasRef} className="editor-wave-canvas" aria-hidden="true" />
                    <div className="editor-shade editor-shade-left" style={{ width: `${startPercent}%` }} />
                    <div className="editor-shade editor-shade-right" style={{ width: `${100 - endPercent}%` }} />
                    <div
                      className="editor-selection-frame"
                      style={{ left: `${startPercent}%`, width: `${Math.max(0, endPercent - startPercent)}%` }}
                    />
                    {playheadPercent !== null && (
                      <div className="editor-playhead" style={{ left: `${playheadPercent}%` }} />
                    )}

                    <button
                      type="button"
                      className="editor-handle editor-handle-start"
                      style={{ left: `${startPercent}%` }}
                      aria-label="تنظیم زمان شروع برش"
                      onPointerDown={handlePointerDown("start")}
                      onPointerMove={handlePointerMove}
                      onPointerUp={handlePointerUp}
                      onPointerCancel={handlePointerUp}
                    >
                      <i />
                    </button>
                    <button
                      type="button"
                      className="editor-handle editor-handle-end"
                      style={{ left: `${endPercent}%` }}
                      aria-label="تنظیم زمان پایان برش"
                      onPointerDown={handlePointerDown("end")}
                      onPointerMove={handlePointerMove}
                      onPointerUp={handlePointerUp}
                      onPointerCancel={handlePointerUp}
                    >
                      <i />
                    </button>
                  </div>
                </div>

                <div className="editor-transport">
                  <div className="editor-transport-main">
                    <button type="button" className="editor-tool-btn is-play" onClick={togglePreview}>
                      {isPlaying ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
                      <span>{isPlaying ? "توقف" : previewOriginal ? "پخش اصلی" : "پیش‌نمایش"}</span>
                    </button>

                    <div className="editor-times">
                      <span className="editor-time-item">شروع <b dir="ltr">{formatPreciseTime(startSec)}</b></span>
                      <span className="editor-duration-pill">مدت <b dir="ltr">{formatPreciseTime(selectedDuration)}</b></span>
                      <span className="editor-time-item">پایان <b dir="ltr">{formatPreciseTime(endSec)}</b></span>
                    </div>
                  </div>

                  <div className="editor-transport-actions">
                    <button type="button" className="editor-tool-btn" onClick={handleAutoTrimSilence}>
                      <Sparkles size={15} />
                      <span>حذف سکوت ابتدا و انتها</span>
                    </button>
                    {filtersActive && (
                      <button
                        type="button"
                        className={`editor-tool-btn is-compare ${previewOriginal ? "is-active" : ""}`}
                        onClick={() => {
                          const next = !previewOriginal;
                          setPreviewOriginal(next);
                          if (isPlaying) void startPreview(startSec, next);
                        }}
                        title="مقایسهٔ صدای اصلی با صدای فیلترشده"
                      >
                        <span>{previewOriginal ? "شنیدن با فیلتر" : "مقایسه با اصلی"}</span>
                      </button>
                    )}
                    <button type="button" className="editor-tool-btn is-subtle" onClick={handleReset} title="بازنشانی همهٔ تغییرات">
                      <RotateCcw size={15} />
                      <span>بازنشانی</span>
                    </button>
                  </div>
                </div>
              </div>

              <div className="editor-studio-grid">
                <div className="editor-polish-card" aria-label="سبک‌های آمادهٔ صدا">
                  <div className="settings-card-head">
                    <span className="settings-card-title">
                      <Wand2 size={15} /> خوش‌صداسازی سریع
                    </span>
                    <span className={`settings-status-badge ${filtersActive ? "is-live" : "settings-status-neutral"}`}>
                      {filters.preset === "custom"
                        ? "تنظیم سفارشی"
                        : PRESET_CARDS.find((p) => p.id === filters.preset)?.label ?? "طبیعی"}
                    </span>
                  </div>

                  <div className="preset-grid" role="radiogroup" aria-label="انتخاب سبک صدا">
                    {PRESET_CARDS.map((preset) => {
                      const selected = filters.preset === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          className={`preset-chip ${selected ? "is-selected" : ""}`}
                          onClick={() => applyPreset(preset.id)}
                        >
                          <span className="preset-chip-icon">{renderPresetIcon(preset.icon)}</span>
                          <span className="preset-chip-copy">
                            <strong>{preset.label}</strong>
                            <small>{preset.hint}</small>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="editor-finetune-card" aria-label="تنظیم دستی و ساده">
                  <div className="settings-card-head editor-finetune-head">
                    <span className="settings-card-title">
                      <SlidersHorizontal size={15} /> تنظیم دستی و ساده
                    </span>
                    <button
                      type="button"
                      className={`fine-tune-mobile-btn ${showFineTune ? "is-open" : ""}`}
                      aria-expanded={showFineTune}
                      onClick={() => setShowFineTune((prev) => !prev)}
                    >
                      <span>{showFineTune ? "بستن" : "نمایش"}</span>
                      <ChevronDown size={14} className="fine-tune-chevron" />
                    </button>
                  </div>

                  <div className={`fine-tune-panel ${showFineTune ? "is-mobile-open" : ""}`}>
                    <div className="preamp-box">
                      <div className="preamp-head">
                        <div>
                          <strong>تقویت صدا (Pre-Amp)</strong>
                          <small>افزایش یا کاهش بلندی صدای ضبط</small>
                        </div>
                        <span className="preamp-badge" dir="ltr">{formatDbLabel(filters.preAmpDb)}</span>
                      </div>
                      <div className="preamp-slider-row" dir="ltr">
                        <span className="preamp-end-label">آرام‌تر</span>
                        <input
                          type="range"
                          className="preamp-slider"
                          min={-6}
                          max={12}
                          step={1}
                          value={filters.preAmpDb}
                          aria-label="تقویت صدای ورودی"
                          onChange={(e) => updateFilter("preAmpDb", Number(e.target.value))}
                        />
                        <span className="preamp-end-label">بلندتر</span>
                      </div>
                    </div>

                    <div className="fine-tune-pills-grid">
                      <div className="setting-group">
                        <div className="setting-group-label">شفافیت کلمات (Clarity)</div>
                        <div className="segmented-control" role="radiogroup" aria-label="شفافیت صدا">
                          {(["off", "mild", "strong"] as FilterLevel[]).map((lvl) => (
                            <button
                              key={lvl}
                              type="button"
                              role="radio"
                              aria-checked={filters.clarity === lvl}
                              className={`segment-btn segment-compact ${filters.clarity === lvl ? "is-selected" : ""}`}
                              onClick={() => updateFilter("clarity", lvl)}
                            >
                              <strong>{lvl === "off" ? "خاموش" : lvl === "mild" ? "متعادل" : "زیاد"}</strong>
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="setting-group">
                        <div className="setting-group-label">گرمی و حجم صدا (Warmth)</div>
                        <div className="segmented-control" role="radiogroup" aria-label="گرمی صدا">
                          {(["off", "mild", "strong"] as FilterLevel[]).map((lvl) => (
                            <button
                              key={lvl}
                              type="button"
                              role="radio"
                              aria-checked={filters.warmth === lvl}
                              className={`segment-btn segment-compact ${filters.warmth === lvl ? "is-selected" : ""}`}
                              onClick={() => updateFilter("warmth", lvl)}
                            >
                              <strong>{lvl === "off" ? "خاموش" : lvl === "mild" ? "ملایم" : "پادکستی"}</strong>
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>

                    <div className="fine-tune-toggle-pills">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={filters.normalize}
                        className={`quick-filter-pill ${filters.normalize ? "is-on" : ""}`}
                        onClick={() => updateFilter("normalize", !filters.normalize)}
                      >
                        <span className="quick-filter-dot" aria-hidden="true" />
                        <span>تنظیم خودکار بلندی (Normalizer)</span>
                      </button>

                      <button
                        type="button"
                        role="switch"
                        aria-checked={filters.leveler}
                        className={`quick-filter-pill ${filters.leveler ? "is-on" : ""}`}
                        onClick={() => updateFilter("leveler", !filters.leveler)}
                      >
                        <span className="quick-filter-dot" aria-hidden="true" />
                        <span>یکدست‌سازی صدا (کمپرسور نرم)</span>
                      </button>

                      <button
                        type="button"
                        role="switch"
                        aria-checked={filters.softenHighs}
                        className={`quick-filter-pill ${filters.softenHighs ? "is-on" : ""}`}
                        onClick={() => updateFilter("softenHighs", !filters.softenHighs)}
                      >
                        <span className="quick-filter-dot" aria-hidden="true" />
                        <span>نرم‌کردن صداهای تیز</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

        <div className="editor-footer">
          <div className="editor-footer-hint">
            <span>خروجی بهینه برای پیام‌رسان‌ها (Ogg Opus)</span>
          </div>
          <div className="editor-footer-actions">
            <button
              type="button"
              className="editor-replace-btn"
              disabled={savingMode !== null}
              onClick={() => void handleSave("replace")}
            >
              <Check size={15} />
              <span>{savingMode === "replace" ? "در حال ذخیره..." : "جایگزینی همین ضبط"}</span>
            </button>
            <button
              type="button"
              className="settings-done editor-copy-btn"
              disabled={savingMode !== null}
              onClick={() => void handleSave("copy")}
            >
              <CopyPlus size={15} />
              <span>{savingMode === "copy" ? "در حال ذخیره..." : "ذخیره به‌عنوان نسخهٔ جدید"}</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
