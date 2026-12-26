import { useEffect } from "react";
import {
  AlertTriangle,
  AppWindow,
  AudioLines,
  Check,
  Download,
  HardDrive,
  Loader2,
  PlusSquare,
  RefreshCw,
  Share,
  ShieldCheck,
  WifiOff,
  X,
} from "lucide-react";
import type { PwaPlatform } from "@/lib/pwa";

export interface PwaInstallModalProps {
  open: boolean;
  isInstalled: boolean;
  canPromptInstall: boolean;
  installing: boolean;
  platform: PwaPlatform;
  onInstall: () => Promise<void>;
  onClose: () => void;
}

export function PwaInstallModal({
  open,
  isInstalled,
  canPromptInstall,
  installing,
  platform,
  onInstall,
  onClose,
}: PwaInstallModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      role="presentation"
    >
      <section
        className="share-modal pwa-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pwa-install-title"
        aria-describedby="pwa-install-desc"
      >
        <div className="pwa-modal-head">
          <div className="pwa-modal-brand">
            <span className="pwa-app-icon" aria-hidden="true">
              <AudioLines size={20} strokeWidth={2.2} />
            </span>
            <div>
              <p className="eyebrow">نصب برنامهٔ وب (PWA)</p>
              <h2 id="pwa-install-title">نصب ویس‌نوت روی دستگاه</h2>
            </div>
          </div>
          <button
            type="button"
            className="modal-close"
            onClick={onClose}
            aria-label="بستن پنجرهٔ نصب"
          >
            <X size={18} />
          </button>
        </div>

        <p id="pwa-install-desc" className="pwa-modal-lead">
          ویس‌نوت را مانند یک برنامهٔ مستقل نصب کنید تا روی دسکتاپ، تبلت یا موبایل سریع‌تر و بدون وابستگی به اینترنت در دسترس باشد.
        </p>

        <ul className="pwa-benefits" aria-label="مزایای نصب">
          <li>
            <span className="pwa-benefit-icon" aria-hidden="true">
              <WifiOff size={15} />
            </span>
            <div>
              <strong>اجرای کامل آفلاین</strong>
              <small>ضبط، ویرایش و مدل‌های محلی بدون نیاز به اینترنت کار می‌کنند.</small>
            </div>
          </li>
          <li>
            <span className="pwa-benefit-icon" aria-hidden="true">
              <AppWindow size={15} />
            </span>
            <div>
              <strong>پنجرهٔ اختصاصی و خلوت</strong>
              <small>باز شدن مستقیم از داک یا صفحهٔ اصلی بدون نوار آدرس مرورگر.</small>
            </div>
          </li>
          <li>
            <span className="pwa-benefit-icon" aria-hidden="true">
              <HardDrive size={15} />
            </span>
            <div>
              <strong>حفظ محلی ضبط‌ها و مدل‌ها</strong>
              <small>همهٔ فایل‌ها و مدل‌های هوش مصنوعی فقط روی همین دستگاه می‌مانند.</small>
            </div>
          </li>
        </ul>

        {isInstalled ? (
          <div className="pwa-status-callout is-ok">
            <Check size={16} />
            <span>ویس‌نوت هم‌اکنون روی این دستگاه نصب شده است.</span>
          </div>
        ) : canPromptInstall ? (
          <div className="pwa-modal-actions">
            <button
              type="button"
              className="pwa-primary-btn"
              disabled={installing}
              onClick={() => void onInstall()}
            >
              {installing ? <Loader2 size={16} className="pwa-spin" /> : <Download size={16} />}
              <span>{installing ? "در حال آماده‌سازی نصب..." : "نصب روی این دستگاه"}</span>
            </button>
            <button type="button" className="pwa-secondary-btn" onClick={onClose}>
              فعلاً نه
            </button>
          </div>
        ) : platform === "ios-safari" ? (
          <>
            <div className="pwa-guide-box" aria-label="راهنمای نصب در سافاری">
              <div className="pwa-guide-title">راهنمای نصب در iPad و iPhone (Safari)</div>
              <ol className="pwa-guide-steps">
                <li>
                  <span className="pwa-step-num">۱</span>
                  <span className="pwa-step-text">
                    در نوار مرورگر Safari دکمهٔ اشتراک‌گذاری <Share size={13} className="pwa-inline-icon" /> (Share) را بزنید.
                  </span>
                </li>
                <li>
                  <span className="pwa-step-num">۲</span>
                  <span className="pwa-step-text">
                    گزینهٔ <PlusSquare size={13} className="pwa-inline-icon" /> <strong>Add to Home Screen</strong> را انتخاب کنید.
                  </span>
                </li>
                <li>
                  <span className="pwa-step-num">۳</span>
                  <span className="pwa-step-text">
                    در بالا دکمهٔ <strong>Add</strong> را بزنید تا آیکون ویس‌نوت اضافه شود.
                  </span>
                </li>
              </ol>
            </div>
            <div className="pwa-modal-actions single">
              <button type="button" className="pwa-secondary-btn" onClick={onClose}>
                متوجه شدم
              </button>
            </div>
          </>
        ) : platform === "ios-other" ? (
          <>
            <div className="pwa-guide-box">
              <div className="pwa-guide-title">نصب در iOS و iPadOS</div>
              <p className="pwa-guide-copy">
                در سیستم‌عامل اپل، افزودن برنامه به صفحهٔ اصلی از طریق مرورگر <strong>Safari</strong> انجام می‌شود. این آدرس را در Safari باز کنید و از منوی Share گزینهٔ <strong>Add to Home Screen</strong> را بزنید.
              </p>
            </div>
            <div className="pwa-modal-actions single">
              <button type="button" className="pwa-secondary-btn" onClick={onClose}>
                بستن
              </button>
            </div>
          </>
        ) : platform === "safari-macos" ? (
          <>
            <div className="pwa-guide-box">
              <div className="pwa-guide-title">نصب در Safari (macOS)</div>
              <p className="pwa-guide-copy">
                از منوی بالای Safari مسیر <strong>File ← Add to Dock</strong> را انتخاب کنید تا ویس‌نوت به‌صورت برنامهٔ مستقل به داک مک اضافه شود.
              </p>
            </div>
            <div className="pwa-modal-actions single">
              <button type="button" className="pwa-secondary-btn" onClick={onClose}>
                بستن
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="pwa-guide-box">
              <div className="pwa-guide-title">نصب از نوار آدرس مرورگر</div>
              <p className="pwa-guide-copy">
                {platform === "firefox"
                  ? "در Firefox می‌توانید از افزونهٔ PWA یا مرورگرهای Chrome / Edge برای نصب به‌صورت پنجرهٔ مستقل استفاده کنید."
                  : "در نوار آدرس Chrome یا Edge روی آیکون نصب (کنار ستارهٔ نشانک) کلیک کنید یا از منوی مرورگر گزینهٔ «Install VoiceNote / نصب برنامه» را انتخاب کنید."}
              </p>
            </div>
            <div className="pwa-modal-actions single">
              <button type="button" className="pwa-secondary-btn" onClick={onClose}>
                بستن
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}

export interface PwaUpdateModalProps {
  open: boolean;
  appVersion: string;
  incomingVersion: string | null;
  updating: boolean;
  isRecordingActive: boolean;
  onApplyUpdate: () => void;
  onClose: () => void;
}

export function PwaUpdateModal({
  open,
  appVersion,
  incomingVersion,
  updating,
  isRecordingActive,
  onApplyUpdate,
  onClose,
}: PwaUpdateModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !updating) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, updating, onClose]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !updating) onClose();
      }}
      role="presentation"
    >
      <section
        className="share-modal pwa-modal pwa-update-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pwa-update-title"
        aria-describedby="pwa-update-desc"
      >
        <div className="pwa-modal-head">
          <div className="pwa-modal-brand">
            <span className="pwa-app-icon is-update" aria-hidden="true">
              <RefreshCw size={19} strokeWidth={2.2} />
            </span>
            <div>
              <p className="eyebrow">به‌روزرسانی آماده</p>
              <h2 id="pwa-update-title">نسخهٔ جدید ویس‌نوت دریافت شد</h2>
            </div>
          </div>
          {!updating && (
            <button
              type="button"
              className="modal-close"
              onClick={onClose}
              aria-label="بستن پنجرهٔ به‌روزرسانی"
            >
              <X size={18} />
            </button>
          )}
        </div>

        <p id="pwa-update-desc" className="pwa-modal-lead">
          نسخهٔ تازه در پس‌زمینه دانلود و آماده شده است. برای اعمال بهبودها و ویژگی‌های جدید، برنامه را یک‌بار بارگذاری مجدد کنید.
        </p>

        {(incomingVersion || appVersion) && (
          <div className="pwa-version-bar" dir="ltr">
            <span>Current: {appVersion}</span>
            {incomingVersion && incomingVersion !== appVersion && (
              <>
                <span aria-hidden="true">→</span>
                <strong>New: {incomingVersion}</strong>
              </>
            )}
          </div>
        )}

        <div className="pwa-status-callout is-ok">
          <ShieldCheck size={16} />
          <span>ضبط‌های ذخیره‌شده، پوشهٔ متصل و مدل‌های هوش مصنوعی دانلودشدهٔ شما کاملاً حفظ می‌شوند.</span>
        </div>

        {isRecordingActive && (
          <div className="pwa-status-callout is-warn" role="alert">
            <AlertTriangle size={16} />
            <span>در حال حاضر ضبط فعال است؛ ابتدا ضبط را پایان دهید و ذخیره کنید تا هیچ بخشی از صدا از دست نرود.</span>
          </div>
        )}

        <div className="pwa-modal-actions">
          <button
            type="button"
            className="pwa-primary-btn"
            disabled={updating || isRecordingActive}
            onClick={onApplyUpdate}
          >
            {updating ? <Loader2 size={16} className="pwa-spin" /> : <RefreshCw size={15} />}
            <span>{updating ? "در حال اعمال به‌روزرسانی..." : "به‌روزرسانی و بارگذاری مجدد"}</span>
          </button>
          <button
            type="button"
            className="pwa-secondary-btn"
            disabled={updating}
            onClick={onClose}
          >
            بعداً
          </button>
        </div>
      </section>
    </div>
  );
}
