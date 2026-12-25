# MONIQUE frontend video assets

The UI uses MONIQUE's photorealistic visual identity: a profile portrait and two looping
clips. All video playback is muted, looped and inline; the speaking clip is only ever
shown while MONIQUE's actual text-to-speech audio is playing, never as a generic
"loading" indicator, and no lip-sync with the generated speech is implied.

## Assets

- `monique-profile.png` — MONIQUE's official portrait (thumbs-up pose). Used as the
  chat-message avatar, the video poster frame, and the login/welcome screen.
- `monique-idle.mp4` — MONIQUE working silently at her desk. Used as the full-bleed
  **Overview**/login background and as the base layer of the **AI Chat** portrait panel
  whenever she isn't speaking (idle, listening, or generating a response).
- `monique-speaking.mp4` — MONIQUE looking at the camera and speaking. Shown as an
  overlay, crossfaded in only while real TTS audio is actively playing (`voiceSpeaking`
  in `App.tsx`, driven by `VoicePanel`'s `onSpeakingChange`), and crossfaded back out the
  moment that audio stops, is interrupted, or fails to play.

## Behavior

1. Login/Overview: full-bleed idle footage behind the interface, dark readable overlay.
2. Pods: no background video.
3. Chat, not speaking (idle, listening, or a text/voice reply being generated): idle
   footage in the left-hand portrait panel, continuously looping.
4. Chat, TTS audio actually playing: speaking footage crossfades in over the idle
   footage and loops until that audio ends, is interrupted, or errors.
5. Audio stops for any reason: crossfades back to idle footage.

Both clips are always mounted and preloaded so the crossfade never shows a loading
state or a black frame; only CSS opacity toggles between them.

On mobile, the portrait panel stacks above the chat. Users with `prefers-reduced-motion:
reduce` do not see autoplaying footage.
