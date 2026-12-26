# Requirements — VoiceNote

VoiceNote is a mobile-first single-page progressive web app for recording audio in a browser and sharing recordings to other devices.

## Recording
- Ask for microphone permission through the browser and communicate recording state clearly.
- Support starting, pausing, resuming, and stopping recordings with accessible mobile-friendly controls.
- Allow playback review before sharing or saving.
- Show a live audio graph driven by microphone input while recording; pause its motion when recording is paused and never imply the idle preview is live input.

## Local-first handling
- Keep recordings on the current device; do not upload audio to an app server.
- Let the user download a recording as an audio file.
- Persist saved recordings locally on the device where browser storage permits, and provide a way to remove them.

## Sharing
- Offer the native Web Share API file share when supported, which lets Android surface nearby share targets and installed apps.
- Prefer sharing the actual audio file through the native share sheet when the user chooses WhatsApp or another file-sharing target.
- Direct messaging links may prefill text only; label this clearly and never imply that they attach the audio file.
- Explain when direct file handoff cannot be supported by a browser/app and provide a download fallback with manual-attachment guidance.
- Never claim that a link share has uploaded or attached the audio file; only share the actual File when the browser accepts file sharing.

## PWA and accessibility
- Provide installable PWA metadata and a usable offline app shell where supported.
- Provide responsive touch-friendly controls, keyboard access, visible focus, and status feedback.
- Do not promise background recording or universal browser/API support; report permissions and unsupported features clearly.

## Persian localization
- The complete interface, accessibility labels, metadata, and PWA install name are in Persian (`fa`) with a right-to-left layout.
- Dates and visible time values use Persian locale formatting; platform names remain recognizable in Persian.
- Use a locally hosted Persian-optimized font, with a system-font fallback.
- Use a joyful, friendly, kid-appropriate visual style with rounded forms, cheerful colors, clear contrast, and simple encouraging Persian copy.
- Place microphone processing controls in a dedicated settings dialog, separate from the main recorder screen.
- Provide local, on-device neural background-noise suppression via DeepFilterNet3 (full-band 48 kHz WebAssembly + AudioWorklet) with a lightweight RNNoise fallback, an 85 Hz high-pass filter, and a smooth voice-proximity noise gate to suppress distant background chatter, with zero server audio uploads.
- Let users enable or disable browser-provided background-noise suppression and echo cancellation; indicate unsupported controls and explain that effectiveness depends on the browser and microphone.
