# VoiceNote Architecture & Design

## Architecture
- The initialized React/Vite frontend is the entire product surface; no account, API, server storage, or database is needed for recording.
- Use the browser `MediaRecorder` API with an acquired microphone stream, selecting the best available supported audio MIME type. Always stop microphone tracks when a recording ends or the view unmounts.
- Store completed recording blobs and metadata in IndexedDB. Use object URLs only for playback and revoke them when no longer used. If persistent browser storage is unavailable, keep the current-session recording usable and provide download/share.
- Share a real `File` through `navigator.canShare({files})` and `navigator.share({files})` when available, allowing Android to offer WhatsApp and nearby-share targets. Direct messaging URLs only prefill text; they cannot attach local files. Download plus manual attachment is the fallback.
- PWA: manifest and same-origin SVG app icon under `client/public`; VitePWA plugin if available, else a lightweight service worker and manifest. Offline fallback is the app shell; recording still requires a secure context, microphone permission, and browser API support.

## Design
The product direction is a clear, quick, mobile-first recorder that feels joyful and welcoming to younger users without sacrificing readability or privacy. **Selected direction: Playful pocket studio**, with a warm light canvas, friendly rounded cards, cheerful mint, coral, butter-yellow, and lilac accents, Vazirmatn typography, and encouraging Persian microcopy. Keep the record action unmistakable and the visual energy focused around capture.

- **Design Movement**: A playful pocket audio journal, using soft shapes and bright stationery colors without turning the screen into a toy.
- **Core Principles**: Record-first; friendly and encouraging; legible at a glance; honest about browser limits; local-first privacy.
- **Color Philosophy**: Warm paper tones and joyful mint, coral, butter-yellow, and lilac accents make the recorder inviting while dark text maintains contrast.
- **Layout Paradigm**: A compact app header, open vertical recorder stage, then a stacked recent-recordings shelf; mobile controls stay within thumb reach.
- **Signature Elements**: A friendly circular record button; a real, colorful microphone graph; small rounded status and privacy badges.
- **Interaction Philosophy**: Tap states are immediate, large, and reversible; share/download appears after the user has a recording; copy remains simple and encouraging.
- **Animation**: The live graph responds to microphone input only during active recording and freezes on pause; keep other motion gentle and respect reduced-motion preferences.
- **Typography System**: Self-hosted Vazirmatn with tabular numerals for the timer; use comfortably sized, high-contrast labels and expressive but readable titles.
- **Brand Essence**: A private, cheerful pocket recorder that makes saving and sharing a voice note feel easy; warm, curious, trustworthy.
- **Brand Voice**: Friendly, simple, reassuring. Persian examples: «آماده‌ای؟ صدات رو ضبط کن!» «صدای تو همین‌جا پیش خودت می‌مونه.»
- **Wordmark & Logo**: VoiceNote wordmark with a custom three-bar signal glyph.
- **Signature Brand Color**: Playful mint `#54D8B6`, balanced with coral `#FF9278`, butter yellow `#FFD76A`, and lilac `#A79BFF`.

## Persian localization
The primary interface language is Persian (`fa`) and the document is right-to-left. Self-host the SIL OFL-licensed Vazirmatn variable font for crisp Persian typography and offline use, with Noto Sans Arabic and Tahoma fallbacks. Use natural RTL flex alignment, Persian-calendar date formatting and Persian numerals for the recording timer. Keep technical share target names recognizable in Persian and preserve browser-native recording/share behavior.

Microphone noise suppression and echo cancellation combine on-device neural speech enhancement with browser/device `MediaTrackConstraints`. The default local neural chain routes `MediaStreamAudioSourceNode -> 85 Hz High-Pass BiquadFilterNode -> DeepFilterNet3 + Voice Clarity AudioWorkletNode (48 kHz WASM via denoise-voice-clarity, with selectable balanced/strong/max attenuation) -> Smooth Voice-Proximity Noise Gate AudioWorkletNode -> AnalyserNode -> MediaStreamAudioDestinationNode -> MediaRecorder`, with a lightweight RNNoise (`@sapphi-red/web-noise-suppressor`) mode and automatic fallback chain (`DeepFilterNet3 -> RNNoise -> standard mic capture`). When a neural engine is active, browser `noiseSuppression` and `autoGainControl` are disabled so browser processing does not double-filter speech or amplify distant voices during pauses. Expose engine, strength, voice-gate, and browser filter controls in the focused settings dialog, persist preferences locally, keep the capture screen minimal with a clickable status pill, and never upload microphone audio.

For the live audio graph, connect the acquired microphone stream to a Web Audio `AnalyserNode`; calculate short-window RMS levels and append them to a rolling, time-ordered histogram of recent recording levels. Do not connect the analyser to the audio destination, so microphone audio is never monitored back to the user. Freeze history on pause; stop the animation loop and close the `AudioContext` when recording ends. If Web Audio is unavailable, recording must still work and the UI must not pretend a static idle graph is live input.
