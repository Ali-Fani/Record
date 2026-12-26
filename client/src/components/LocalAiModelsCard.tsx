import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Cpu, Download, Mic, Square, Trash2, UserCheck } from "lucide-react";
import { toast } from "sonner";
import { decodeClipToMonoPcm } from "@/lib/audio-editor";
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

function formatMb(bytes: number | null, fallbackMb: number): string {
  const mb = bytes && bytes > 0 ? bytes / (1024 * 1024) : fallbackMb;
  return `${new Intl.NumberFormat("fa-IR", { maximumFractionDigits: 1 }).format(mb)} MB`;
}

export default function LocalAiModelsCard() {
  const cacheSupported = isModelCacheSupported();
  const [statuses, setStatuses] = useState<Record<ClientModelId, ClientModelStatus> | null>(null);
  const [downloading, setDownloading] = useState<Partial<Record<ClientModelId, number>>>({});
  const [voiceprint, setVoiceprint] = useState<StoredVoiceprint | null>(() => loadUserVoiceprint());
  const [enrolling, setEnrolling] = useState(false);
  const [enrollSecondsLeft, setEnrollSecondsLeft] = useState(0);
  const [processingEnroll, setProcessingEnroll] = useState(false);

  const enrollStreamRef = useRef<MediaStream | null>(null);
  const enrollRecorderRef = useRef<MediaRecorder | null>(null);
  const enrollTimerRef = useRef<number | null>(null);

  const refreshStatuses = useCallback(async () => {
    setStatuses(await getAllModelStatuses());
  }, []);

  useEffect(() => {
    void refreshStatuses();
    return () => {
      if (enrollTimerRef.current !== null) window.clearInterval(enrollTimerRef.current);
      if (enrollRecorderRef.current && enrollRecorderRef.current.state !== "inactive") {
        enrollRecorderRef.current.stop();
      }
      enrollStreamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, [refreshStatuses]);

  const handleDownload = async (id: ClientModelId) => {
    if (downloading[id] !== undefined) return;
    setDownloading((prev) => ({ ...prev, [id]: 1 }));
    try {
      await downloadModelToCache(id, ({ percent }) => {
        setDownloading((prev) => ({ ...prev, [id]: percent }));
      });
      await refreshStatuses();
      toast.success(`مدل روی دستگاه ذخیره شد؛ دیگر نیازی به دانلود مجدد نیست.`);
    } catch {
      toast.error("دانلود مدل ناموفق بود. اتصال اینترنت را بررسی کنید و دوباره تلاش کنید.");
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
    if (enrollRecorderRef.current && enrollRecorderRef.current.state !== "inactive") {
      enrollRecorderRef.current.stop();
    }
  }, []);

  const startVoiceEnrollment = async () => {
    if (enrolling || processingEnroll) return;
    if (!statuses?.["campplus-sv"]?.cached) {
      toast.info("ابتدا مدل تشخیص صدای خودتان (CAM++) را دانلود کنید.");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      toast.error("این مرورگر از ضبط میکروفون پشتیبانی نمی‌کند.");
      return;
    }
    try {
      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: { ideal: 1 } },
      });
      enrollStreamRef.current = micStream;
      const chunks: BlobPart[] = [];
      const recorder = new MediaRecorder(micStream);
      enrollRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data.size) chunks.push(ev.data);
      };

      recorder.onstop = async () => {
        micStream.getTracks().forEach((t) => t.stop());
        enrollStreamRef.current = null;
        enrollRecorderRef.current = null;
        setEnrolling(false);
        setEnrollSecondsLeft(0);

        const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
        if (!blob.size) return;

        setProcessingEnroll(true);
        try {
          const decoded = await decodeClipToMonoPcm(blob);
          if (decoded.duration < 1.5) {
            toast.error("نمونهٔ صدا کوتاه بود؛ حداقل ۳ تا ۵ ثانیه معمولی صحبت کنید.");
            return;
          }
          const emb = await extractSpeakerEmbedding(decoded.samples, decoded.sampleRate);
          const stored: StoredVoiceprint = {
            embedding: Array.from(emb),
            createdAt: Date.now(),
            durationSec: decoded.duration,
          };
          saveUserVoiceprint(stored);
          setVoiceprint(stored);
          toast.success("اثر صدای شما به‌صورت محلی ثبت شد");
        } catch {
          toast.error("ساخت اثر صدا ناموفق بود. دوباره تلاش کنید.");
        } finally {
          setProcessingEnroll(false);
        }
      };

      recorder.start(250);
      setEnrolling(true);
      let remaining = 5;
      setEnrollSecondsLeft(remaining);
      enrollTimerRef.current = window.setInterval(() => {
        remaining -= 1;
        setEnrollSecondsLeft(remaining);
        if (remaining <= 0) {
          stopEnrollmentRecording();
        }
      }, 1000);
    } catch {
      toast.error("دسترسی به میکروفون برای ثبت نمونهٔ صدا ممکن نشد.");
    }
  };

  const handleClearVoiceprint = () => {
    clearUserVoiceprint();
    setVoiceprint(null);
    toast.success("اثر صدای ذخیره‌شده حذف شد");
  };

  const cachedCount = statuses ? MODEL_ORDER.filter((id) => statuses[id]?.cached).length : 0;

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
                    <Download size={13} />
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

      <div className="voiceprint-box">
        <div className="voiceprint-head">
          <span className="voiceprint-title">
            <UserCheck size={14} /> اثر صدای شما (برای حذف صدای دیگران)
          </span>
          {voiceprint && <span className="settings-status-badge is-live">ثبت‌شده · محلی</span>}
        </div>
        <p className="voiceprint-desc">
          {voiceprint
            ? "نمونهٔ صدای شما به‌صورت محلی ذخیره شده است. در ویرایشگر صدا می‌توانید گزینهٔ «فقط صدای من» را بزنید."
            : "۵ ثانیه در محیط آرام صحبت کنید تا ویس‌نوت صدای شما را بشناسد و در ویرایشگر صدای افراد دیگر را حذف کند."}
        </p>
        <div className="folder-action-row">
          {enrolling ? (
            <button type="button" className="folder-mini-btn is-danger" onClick={stopEnrollmentRecording}>
              <Square size={13} fill="currentColor" />
              <span>
                در حال ضبط نمونه ({new Intl.NumberFormat("fa-IR").format(Math.max(1, enrollSecondsLeft))} ثانیه)...
              </span>
            </button>
          ) : (
            <button
              type="button"
              className="folder-mini-btn is-primary"
              disabled={!statuses?.["campplus-sv"]?.cached || processingEnroll}
              onClick={() => void startVoiceEnrollment()}
            >
              <Mic size={14} />
              <span>
                {processingEnroll
                  ? "در حال ساخت اثر صدا..."
                  : voiceprint
                    ? "ثبت مجدد نمونهٔ صدا"
                    : "ضبط ۵ ثانیه نمونهٔ صدا"}
              </span>
            </button>
          )}
          {voiceprint && (
            <button type="button" className="folder-mini-btn is-danger" onClick={handleClearVoiceprint}>
              <Trash2 size={13} /> حذف اثر صدا
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
