import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Cpu,
  Download,
  Loader2,
  Mic,
  RefreshCw,
  Square,
  Trash2,
  UserCheck,
} from "lucide-react";
import { toast } from "sonner";
import { decodeClipToMonoPcm, detectTrimSilenceRange } from "@/lib/audio-editor";
import {
  clearUserVoiceprint,
  extractSpeakerEmbedding,
  loadUserVoiceprint,
  resetClientAiSessions,
  saveUserVoiceprint,
  type StoredVoiceprint,
} from "@/lib/client-ai";
import {
  CLIENT_MODEL_SPECS,
  deleteCachedModel,
  downloadModelToCache,
  getAllModelStatuses,
  isModelCacheSupported,
  type ClientModelId,
  type ClientModelStatus,
} from "@/lib/model-store";

const MODEL_ORDER: ClientModelId[] = ["silero-vad", "campplus-sv", "deepfilternet3"];
const ENROLL_DURATION_SEC = 10;
const ENROLL_MIN_SPEECH_SEC = 3.5;

const ENROLL_SAMPLE_PROMPTS: readonly string[] = [
  "سلام، امروز هوا خیلی خوب است و من دارم صدای خودم را برای ویس‌نوت ثبت می‌کنم. با این نمونهٔ کوتاه، برنامه می‌تواند صدای طبیعی من را از صداهای اطراف تشخیص دهد تا یادداشت‌های صوتی‌ام همیشه شفاف، واضح و بدون مزاحمت باشند.",
  "من از ویس‌نوت برای ثبت ایده‌ها، یادداشت‌های روزانه و پیام‌های صوتی استفاده می‌کنم. خواندن این چند جمله با لحن عادی کمک می‌کند هوش مصنوعی دستگاه، لحن و ویژگی‌های صدای من را دقیق‌تر بشناسد.",
  "یک، دو، سه؛ صدای من کاملاً طبیعی و آرام است. دوست دارم هر وقت یادداشت صوتی ضبط می‌کنم، فقط صدای خودم با کیفیت شفاف باقی بماند و همهمهٔ محیط یا گفت‌وگوی اطرافیان به‌راحتی حذف شود.",
];

function formatMb(bytes: number | null, fallbackMb: number): string {
  const mb = bytes && bytes > 0 ? bytes / (1024 * 1024) : fallbackMb;
  return `${new Intl.NumberFormat("fa-IR", { maximumFractionDigits: 1 }).format(mb)} MB`;
}

function pickEnrollmentMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return undefined;
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/mp4",
  ];
  return candidates.find((mime) => MediaRecorder.isTypeSupported(mime));
}

export default function LocalAiModelsCard() {
  const cacheSupported = isModelCacheSupported();
  const [statuses, setStatuses] = useState<Record<ClientModelId, ClientModelStatus> | null>(null);
  const [downloading, setDownloading] = useState<Partial<Record<ClientModelId, number>>>({});
  const [voiceprint, setVoiceprint] = useState<StoredVoiceprint | null>(() => loadUserVoiceprint());
  const [promptIndex, setPromptIndex] = useState(0);
  const [enrolling, setEnrolling] = useState(false);
  const [enrollElapsedSec, setEnrollElapsedSec] = useState(0);
  const [enrollMicLevel, setEnrollMicLevel] = useState(0);
  const [processingEnroll, setProcessingEnroll] = useState(false);

  const enrollStreamRef = useRef<MediaStream | null>(null);
  const enrollRecorderRef = useRef<MediaRecorder | null>(null);
  const enrollTimerRef = useRef<number | null>(null);
  const enrollMeterCtxRef = useRef<AudioContext | null>(null);
  const enrollMeterRafRef = useRef<number | null>(null);

  const refreshStatuses = useCallback(async () => {
    setStatuses(await getAllModelStatuses());
  }, []);

  const cleanupEnrollMeter = useCallback(() => {
    if (enrollMeterRafRef.current !== null) {
      window.cancelAnimationFrame(enrollMeterRafRef.current);
      enrollMeterRafRef.current = null;
    }
    if (enrollMeterCtxRef.current && enrollMeterCtxRef.current.state !== "closed") {
      void enrollMeterCtxRef.current.close().catch(() => undefined);
    }
    enrollMeterCtxRef.current = null;
    setEnrollMicLevel(0);
  }, []);

  useEffect(() => {
    void refreshStatuses();
    return () => {
      if (enrollTimerRef.current !== null) window.clearInterval(enrollTimerRef.current);
      cleanupEnrollMeter();
      if (enrollRecorderRef.current && enrollRecorderRef.current.state !== "inactive") {
        enrollRecorderRef.current.stop();
      }
      enrollStreamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, [refreshStatuses, cleanupEnrollMeter]);

  const handleDownload = async (id: ClientModelId): Promise<boolean> => {
    if (downloading[id] !== undefined) return false;
    setDownloading((prev) => ({ ...prev, [id]: 1 }));
    try {
      await downloadModelToCache(id, ({ percent }) => {
        setDownloading((prev) => ({ ...prev, [id]: percent }));
      });
      await refreshStatuses();
      toast.success("مدل روی دستگاه ذخیره شد؛ دیگر نیازی به دانلود مجدد نیست.");
      return true;
    } catch {
      toast.error("دانلود مدل ناموفق بود. اتصال اینترنت را بررسی کنید و دوباره تلاش کنید.");
      return false;
    } finally {
      setDownloading((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  };

  const handleDelete = async (id: ClientModelId) => {
    await deleteCachedModel(id);
    resetClientAiSessions();
    await refreshStatuses();
    toast.success("مدل از حافظهٔ دستگاه حذف شد");
  };

  const stopEnrollmentRecording = useCallback(() => {
    if (enrollTimerRef.current !== null) {
      window.clearInterval(enrollTimerRef.current);
      enrollTimerRef.current = null;
    }
    cleanupEnrollMeter();
    if (enrollRecorderRef.current && enrollRecorderRef.current.state !== "inactive") {
      enrollRecorderRef.current.stop();
    }
  }, [cleanupEnrollMeter]);

  const startVoiceEnrollment = async () => {
    if (enrolling || processingEnroll) return;

    // If CAM++ isn't downloaded yet, download it cleanly on this explicit click
    if (!statuses?.["campplus-sv"]?.cached) {
      if (!cacheSupported) {
        toast.error("این مرورگر از حافظهٔ Cache برای نگهداری مدل پشتیبانی نمی‌کند.");
        return;
      }
      const ok = await handleDownload("campplus-sv");
      if (ok) {
        toast.info("مدل آماده شد! حالا دکمهٔ ضبط را بزنید و متن نمونه را با صدای عادی بخوانید.");
      }
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia || typeof window.MediaRecorder === "undefined") {
      toast.error("این مرورگر از ضبط میکروفون پشتیبانی نمی‌کند.");
      return;
    }

    try {
      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: { ideal: 1 } },
      });
      enrollStreamRef.current = micStream;

      // Live mic level meter so the user immediately sees their voice is being captured
      try {
        const ctx = new AudioContext();
        enrollMeterCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(micStream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        const data = new Uint8Array(analyser.fftSize);
        const tickMeter = () => {
          if (!enrollMeterCtxRef.current) return;
          analyser.getByteTimeDomainData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i++) {
            const v = (data[i] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.sqrt(sum / data.length);
          setEnrollMicLevel(Math.min(1, rms * 4.5));
          enrollMeterRafRef.current = window.requestAnimationFrame(tickMeter);
        };
        enrollMeterRafRef.current = window.requestAnimationFrame(tickMeter);
      } catch {
        // Level meter is decorative; proceed even if AudioContext fails
      }

      const chunks: BlobPart[] = [];
      const mimeType = pickEnrollmentMimeType();
      const recorder = mimeType
        ? new MediaRecorder(micStream, { mimeType })
        : new MediaRecorder(micStream);
      enrollRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data.size) chunks.push(ev.data);
      };

      recorder.onstop = async () => {
        micStream.getTracks().forEach((t) => t.stop());
        enrollStreamRef.current = null;
        enrollRecorderRef.current = null;
        cleanupEnrollMeter();
        setEnrolling(false);
        setEnrollElapsedSec(0);

        const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || "audio/webm" });
        if (!blob.size) {
          toast.error("صدایی ضبط نشد؛ میکروفون را بررسی کنید و دوباره تلاش کنید.");
          return;
        }

        setProcessingEnroll(true);
        try {
          const decoded = await decodeClipToMonoPcm(blob);
          if (decoded.duration < ENROLL_MIN_SPEECH_SEC) {
            toast.error("نمونهٔ صدا کوتاه بود؛ حداقل ۵ تا ۱۰ ثانیه متن نمونه را بخوانید.");
            return;
          }

          // Trim dead silence at the start/end so CMVN and CAM++ focus cleanly on speech
          const bounds = detectTrimSilenceRange(decoded.samples, decoded.sampleRate);
          const startSample = Math.max(0, Math.floor(bounds.startSec * decoded.sampleRate));
          const endSample = Math.min(decoded.samples.length, Math.ceil(bounds.endSec * decoded.sampleRate));
          const speechSlice =
            endSample - startSample >= decoded.sampleRate * 2.5
              ? decoded.samples.subarray(startSample, endSample)
              : decoded.samples;

          const emb = await extractSpeakerEmbedding(speechSlice, decoded.sampleRate);
          const stored: StoredVoiceprint = {
            embedding: Array.from(emb),
            createdAt: Date.now(),
            durationSec: speechSlice.length / decoded.sampleRate,
          };
          saveUserVoiceprint(stored);
          setVoiceprint(stored);
          toast.success("اثر صدای شما با موفقیت ثبت و به‌صورت محلی ذخیره شد.");
        } catch (err) {
          const detail = err instanceof Error ? err.message : "";
          if (detail.includes("CAMPPLUS_NOT_CACHED")) {
            toast.error("مدل تشخیص صدا در حافظه یافت نشد؛ لطفاً دوباره دانلود کنید.");
          } else {
            toast.error("ساخت اثر صدا ناموفق بود. در محیط آرام‌تر دوباره تلاش کنید.");
          }
        } finally {
          setProcessingEnroll(false);
        }
      };

      recorder.start();
      setEnrolling(true);
      const startedAt = Date.now();
      setEnrollElapsedSec(0);
      enrollTimerRef.current = window.setInterval(() => {
        const elapsed = (Date.now() - startedAt) / 1000;
        setEnrollElapsedSec(Math.min(ENROLL_DURATION_SEC, elapsed));
        if (elapsed >= ENROLL_DURATION_SEC) {
          stopEnrollmentRecording();
        }
      }, 150);
    } catch (err) {
      cleanupEnrollMeter();
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        toast.error("دسترسی میکروفون رد شد؛ از تنظیمات مرورگر اجازهٔ میکروفون را فعال کنید.");
      } else {
        toast.error("دسترسی به میکروفون برای ثبت نمونهٔ صدا ممکن نشد.");
      }
    }
  };

  const handleClearVoiceprint = () => {
    clearUserVoiceprint();
    setVoiceprint(null);
    toast.success("اثر صدای ذخیره‌شده حذف شد");
  };

  const cachedCount = statuses ? MODEL_ORDER.filter((id) => statuses[id]?.cached).length : 0;
  const campplusCached = Boolean(statuses?.["campplus-sv"]?.cached);
  const campplusDownloading = downloading["campplus-sv"] !== undefined;
  const secondsLeft = Math.max(1, Math.ceil(ENROLL_DURATION_SEC - enrollElapsedSec));
  const enrollProgressPct = Math.min(100, Math.round((enrollElapsedSec / ENROLL_DURATION_SEC) * 100));

  return (
    <div className="settings-card settings-card-models" aria-label="مدل‌های هوش مصنوعی محلی">
      <div className="settings-card-head">
        <span className="settings-card-title">
          <Cpu size={15} /> مدل‌های هوشمند اختیاری (روی دستگاه)
        </span>
        <span className={`settings-status-badge ${cachedCount > 0 ? "is-live" : ""}`}>
          {new Intl.NumberFormat("fa-IR").format(cachedCount)} از {new Intl.NumberFormat("fa-IR").format(MODEL_ORDER.length)} روی دستگاه
        </span>
      </div>

      <p className="folder-desc">
        این مدل‌ها کاملاً اختیاری هستند، فقط یک‌بار دانلود می‌شوند و برای همیشه به‌صورت آفلاین در حافظهٔ همین دستگاه باقی می‌مانند (بدون سرور).
      </p>

      <div className="ai-model-list">
        {MODEL_ORDER.map((id) => {
          const spec = CLIENT_MODEL_SPECS[id];
          const status = statuses?.[id];
          const progress = downloading[id];
          const isBusy = progress !== undefined;
          return (
            <div className="ai-model-row" key={id}>
              <div className="ai-model-copy">
                <strong>{spec.title}</strong>
                <small>{spec.subtitle}</small>
                <span className="ai-model-meta">
                  {status?.cached ? (
                    <em className="ai-cached-tag">
                      <Check size={11} /> ذخیره‌شده ({formatMb(status.sizeBytes, spec.approxSizeMb)})
                    </em>
                  ) : (
                    <span>حجم دانلود یک‌باره: حدود {formatMb(null, spec.approxSizeMb)}</span>
                  )}
                </span>
              </div>

              <div className="ai-model-actions">
                {status?.cached ? (
                  <button
                    type="button"
                    className="folder-mini-btn is-danger"
                    onClick={() => void handleDelete(id)}
                    title="حذف مدل از حافظهٔ دستگاه"
                  >
                    <Trash2 size={13} />
                    <span>حذف</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="folder-mini-btn is-primary"
                    disabled={!cacheSupported || isBusy}
                    onClick={() => void handleDownload(id)}
                  >
                    {isBusy ? <Loader2 size={13} className="pwa-spin" /> : <Download size={13} />}
                    <span>
                      {isBusy
                        ? `${new Intl.NumberFormat("fa-IR").format(progress)}٪`
                        : "دانلود"}
                    </span>
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className={`voiceprint-box ${enrolling ? "is-enrolling" : ""}`}>
        <div className="voiceprint-head">
          <span className="voiceprint-title">
            <UserCheck size={14} /> اثر صدای شما (برای حذف صدای دیگران)
          </span>
          {voiceprint ? (
            <span className="settings-status-badge is-live">
              ثبت‌شده · {new Intl.NumberFormat("fa-IR", { maximumFractionDigits: 0 }).format(voiceprint.durationSec)} ثانیه
            </span>
          ) : !campplusCached ? (
            <span className="settings-status-badge settings-status-amber">نیازمند مدل CAM++</span>
          ) : null}
        </div>

        <p className="voiceprint-desc">
          {voiceprint
            ? "نمونهٔ صدای شما به‌صورت محلی ذخیره شده است. در ویرایشگر صدا می‌توانید گزینهٔ «فقط صدای من» را بزنید."
            : "حدود ۱۰ ثانیه با لحن عادی متن زیر را در محیط آرام بخوانید تا مدل CAM++ صدای شما را با دقت بالا بشناسد."}
        </p>

        <div className={`voiceprint-prompt-card ${enrolling ? "is-live" : ""}`}>
          <div className="voiceprint-prompt-head">
            <span>متن پیشنهادی برای خواندن</span>
            {!enrolling && (
              <button
                type="button"
                className="voiceprint-cycle-btn"
                onClick={() => setPromptIndex((prev) => (prev + 1) % ENROLL_SAMPLE_PROMPTS.length)}
              >
                <RefreshCw size={11} />
                <span>متن دیگر</span>
              </button>
            )}
          </div>
          <blockquote>«{ENROLL_SAMPLE_PROMPTS[promptIndex]}»</blockquote>

          {enrolling && (
            <div className="voiceprint-live-status">
              <div className="voiceprint-progress-track" aria-hidden="true">
                <span className="voiceprint-progress-fill" style={{ width: `${enrollProgressPct}%` }} />
              </div>
              <div className="voiceprint-live-meta">
                <span className="voiceprint-mic-pill">
                  <i
                    className="voiceprint-mic-dot"
                    style={{ transform: `scale(${0.85 + enrollMicLevel * 0.75})` }}
                  />
                  در حال گوش دادن...
                </span>
                <span>
                  {new Intl.NumberFormat("fa-IR").format(secondsLeft)} ثانیه باقی‌مانده
                </span>
              </div>
            </div>
          )}
        </div>

        <div className="folder-action-row">
          {enrolling ? (
            <button type="button" className="folder-mini-btn is-danger" onClick={stopEnrollmentRecording}>
              <Square size={13} fill="currentColor" />
              <span>
                {enrollElapsedSec >= 5
                  ? `پایان و ذخیره (${new Intl.NumberFormat("fa-IR").format(secondsLeft)} ثانیه تا پایان خودکار)`
                  : `در حال ضبط نمونه (${new Intl.NumberFormat("fa-IR").format(secondsLeft)} ثانیه)...`}
              </span>
            </button>
          ) : !campplusCached ? (
            <button
              type="button"
              className="folder-mini-btn is-primary"
              disabled={!cacheSupported || campplusDownloading}
              onClick={() => void startVoiceEnrollment()}
            >
              {campplusDownloading ? <Loader2 size={14} className="pwa-spin" /> : <Download size={14} />}
              <span>
                {campplusDownloading
                  ? `در حال دانلود مدل تشخیص صدا (${new Intl.NumberFormat("fa-IR").format(downloading["campplus-sv"] ?? 0)}٪)...`
                  : "دانلود مدل تشخیص صدا (۸٫۲ MB) برای ثبت اثر صدا"}
              </span>
            </button>
          ) : (
            <button
              type="button"
              className="folder-mini-btn is-primary"
              disabled={processingEnroll}
              onClick={() => void startVoiceEnrollment()}
            >
              {processingEnroll ? <Loader2 size={14} className="pwa-spin" /> : <Mic size={14} />}
              <span>
                {processingEnroll
                  ? "در حال ساخت اثر صدا..."
                  : voiceprint
                    ? "ضبط مجدد نمونهٔ صدا (۱۰ ثانیه)"
                    : "ضبط ۱۰ ثانیه نمونهٔ صدا"}
              </span>
            </button>
          )}
          {voiceprint && !enrolling && (
            <button type="button" className="folder-mini-btn is-danger" onClick={handleClearVoiceprint}>
              <Trash2 size={13} /> حذف اثر صدا
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
