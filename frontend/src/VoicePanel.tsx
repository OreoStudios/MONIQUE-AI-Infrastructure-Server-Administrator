import { useCallback, useEffect, useRef, useState } from "react";
import { api, speakText, transcribeAudio, AuthenticationRequiredError, type AssistantPreferences } from "./api";
import { microphoneEnabled, vadThresholds } from "./voicePolicy";

type VoiceState = "idle" | "connecting" | "connected";

// Raw PCM capture for auto-listening mode. A fixed ~85ms chunk size (at 48kHz) keeps
// the VAD responsive; chunks are plain Float32 samples (no container framing), so a
// subset of them can be safely sliced out to recover the few hundred ms *before* the
// VAD actually crossed its threshold - without this preroll, the first word of every
// utterance gets clipped, because by the time rising volume is detected the speaker
// has already been talking for a beat.
const PCM_BUFFER_SIZE = 4096;
const PREROLL_CHUNKS = 4;
const MIN_UTTERANCE_SAMPLES_SECONDS = 0.3;

type VoiceResources = {
  stream: MediaStream;
  // push-to-talk (manual) capture: a fresh recorder per press, webm/opus container.
  recorder?: MediaRecorder;
  chunks: Blob[];
  // auto-listening capture: continuous raw PCM, sliced per utterance (see above).
  audioCtx?: AudioContext;
  scriptNode?: ScriptProcessorNode;
  silentGain?: GainNode;
  pcmChunks: Float32Array[];
  utteranceStart: number | null;
  playback: HTMLAudioElement;
  playbackUrl?: string;
  preferences: AssistantPreferences;
  manual: boolean;
  muted: boolean;
  recording: boolean;
  speaking: boolean;
  busy: boolean;
  silenceSince: number;
  generation: number;
};

type VoicePanelProps = {
  onSessionExpired: () => void;
  onSpeakingChange: (speaking: boolean) => void;
  onUtterance: (text: string) => Promise<string[]>;
  podId: string;
  executionEnabled: boolean;
  trustOnFirstUse?: boolean;
};

function friendlyError(error: unknown): string {
  if (error instanceof DOMException && error.name === "NotAllowedError") {
    return "Microphone permission was denied. Allow microphone access to start voice chat.";
  }
  if (error instanceof DOMException && error.name === "NotFoundError") {
    return "No microphone was found on this device.";
  }
  if (error instanceof Error) return error.message;
  return "Could not start voice chat.";
}

function pcmRms(data: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
  return Math.sqrt(sum / data.length);
}

function flattenPcm(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.length; }
  return out;
}

/** Minimal 16-bit PCM mono WAV encoder - raw samples have no codec/container concerns. */
function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeString = (offset: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i)); };
  writeString(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/**
 * Turn-based voice over MONIQUE's own backend: a captured utterance is transcribed by
 * a self-hosted speech-to-text engine, run through the same /ai/chat + autonomous
 * execution path as text chat, and the natural-language reply is spoken back by a
 * self-hosted Kokoro text-to-speech engine. No third party ever sees the audio.
 * Microphone access starts only on the user's button click.
 */
export default function VoicePanel({ onSessionExpired, onSpeakingChange, onUtterance, podId, executionEnabled, trustOnFirstUse }: VoicePanelProps) {
  const [state, setState] = useState<VoiceState>("idle");
  const [microphoneMuted, setMicrophoneMuted] = useState(false);
  const [speakerMuted, setSpeakerMuted] = useState(false);
  const [error, setError] = useState("");
  const [manual, setManual] = useState(false);
  const [holding, setHolding] = useState(false);
  const [busy, setBusy] = useState(false);
  const resourcesRef = useRef<VoiceResources | null>(null);
  const mountedRef = useRef(true);
  const speakerMutedRef = useRef(false);
  const voiceExecution = executionEnabled && Boolean(podId);

  const resetMic = useCallback((current: VoiceResources) => {
    const enabled = microphoneEnabled({
      muted: current.muted, manual: current.manual, pressed: current.recording,
      talking: current.speaking, allowInterruptions: current.preferences.allowInterruptions,
    });
    current.stream.getAudioTracks().forEach(track => { track.enabled = enabled; });
  }, []);

  const stop = useCallback(() => {
    const current = resourcesRef.current;
    resourcesRef.current = null;
    if (current) {
      current.generation++;
      if (current.recorder && current.recorder.state !== "inactive") current.recorder.stop();
      if (current.scriptNode) current.scriptNode.disconnect();
      if (current.silentGain) current.silentGain.disconnect();
      current.stream.getTracks().forEach(track => track.stop());
      current.playback.pause();
      if (current.playbackUrl) URL.revokeObjectURL(current.playbackUrl);
      current.playback.remove();
      void current.audioCtx?.close();
    }
    onSpeakingChange(false);
    if (mountedRef.current) {
      setState("idle");
      setMicrophoneMuted(false);
      setHolding(false);
      setBusy(false);
    }
  }, [onSpeakingChange]);

  useEffect(() => {
    mountedRef.current = true;
    const hide = () => { if (document.hidden) stop(); };
    const unload = () => stop();
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", unload);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", unload);
      mountedRef.current = false;
      stop();
    };
  }, [stop]);

  const speak = useCallback(async (resources: VoiceResources, text: string) => {
    const generation = resources.generation;
    let blob: Blob;
    try {
      blob = await speakText(text);
    } catch (err) {
      if (err instanceof AuthenticationRequiredError) { stop(); onSessionExpired(); return; }
      if (resourcesRef.current === resources) setError(err instanceof Error ? err.message : "Could not speak the reply.");
      return;
    }
    if (resourcesRef.current !== resources || generation !== resources.generation) return;
    if (resources.playbackUrl) URL.revokeObjectURL(resources.playbackUrl);
    const url = URL.createObjectURL(blob);
    resources.playbackUrl = url;
    resources.playback.src = url;
    resources.playback.muted = speakerMutedRef.current;
    resources.speaking = true;
    resetMic(resources);
    onSpeakingChange(true);
    await new Promise<void>(resolve => {
      const done = () => { resources.playback.removeEventListener("ended", done); resources.playback.removeEventListener("pause", done); resolve(); };
      resources.playback.addEventListener("ended", done);
      resources.playback.addEventListener("pause", done);
      void resources.playback.play().catch(() => { setError("Tap the speaker control to allow audio playback."); done(); });
    });
    if (resourcesRef.current !== resources || generation !== resources.generation) return;
    resources.speaking = false;
    resetMic(resources);
    onSpeakingChange(false);
  }, [onSessionExpired, onSpeakingChange, resetMic, stop]);

  const handleUtterance = useCallback(async (resources: VoiceResources, blob: Blob) => {
    resources.busy = true;
    setBusy(true);
    try {
      const { text } = await transcribeAudio(blob);
      if (resourcesRef.current !== resources) return;
      if (!text) return;
      const spoken = await onUtterance(text);
      if (resourcesRef.current !== resources) return;
      for (const line of spoken) {
        if (resourcesRef.current !== resources) return;
        await speak(resources, line);
      }
    } catch (err) {
      if (err instanceof AuthenticationRequiredError) { stop(); onSessionExpired(); return; }
      if (resourcesRef.current === resources) setError(err instanceof Error ? err.message : "The voice request failed.");
    } finally {
      if (resourcesRef.current === resources) { resources.busy = false; setBusy(false); }
    }
  }, [onSessionExpired, onUtterance, speak, stop]);

  // --- push-to-talk capture (unchanged: a fresh recorder per press has no onset-loss
  // concern, since the user presses the button right as they start talking) ---
  const beginRecording = useCallback((resources: VoiceResources) => {
    if (resources.recording || resources.busy) return;
    resources.chunks = [];
    const recorder = new MediaRecorder(resources.stream);
    recorder.ondataavailable = (e) => { if (e.data.size > 0) resources.chunks.push(e.data); };
    recorder.onstop = () => {
      const blob = new Blob(resources.chunks, { type: recorder.mimeType || "audio/webm" });
      resources.chunks = [];
      if (blob.size >= 2000) void handleUtterance(resources, blob);
    };
    resources.recorder = recorder;
    resources.recording = true;
    resetMic(resources);
    recorder.start();
  }, [handleUtterance, resetMic]);

  const endRecording = useCallback((resources: VoiceResources) => {
    if (!resources.recording) return;
    resources.recording = false;
    resetMic(resources);
    if (resources.recorder && resources.recorder.state !== "inactive") resources.recorder.stop();
  }, [resetMic]);

  // --- auto-listening capture: continuous raw PCM + rolling preroll buffer ---
  const finalizeUtterance = useCallback((resources: VoiceResources) => {
    const start = resources.utteranceStart ?? 0;
    const slice = resources.pcmChunks.slice(start);
    resources.pcmChunks = resources.pcmChunks.slice(-PREROLL_CHUNKS);
    resources.utteranceStart = null;
    resources.recording = false;
    resetMic(resources);
    const samples = flattenPcm(slice);
    const sampleRate = resources.audioCtx?.sampleRate ?? 48000;
    if (samples.length < sampleRate * MIN_UTTERANCE_SAMPLES_SECONDS) return; // too short to be real speech
    void handleUtterance(resources, encodeWav(samples, sampleRate));
  }, [handleUtterance, resetMic]);

  const handlePcmChunk = useCallback((resources: VoiceResources, chunk: Float32Array) => {
    if (resourcesRef.current !== resources) return;
    resources.pcmChunks.push(chunk);
    const thresholds = vadThresholds(resources.preferences.noiseMode);
    const level = pcmRms(chunk);
    const now = Date.now();
    if (level >= thresholds.speechRms) {
      resources.silenceSince = 0;
      if (!resources.muted && resources.utteranceStart === null && !resources.busy) {
        if (resources.speaking && resources.preferences.allowInterruptions) {
          resources.generation++;
          resources.playback.pause();
          resources.speaking = false;
          onSpeakingChange(false);
        }
        if (!resources.speaking) {
          // Include a few preceding chunks so the onset of speech isn't clipped.
          resources.utteranceStart = Math.max(0, resources.pcmChunks.length - 1 - PREROLL_CHUNKS);
          resources.recording = true;
          resetMic(resources);
        }
      }
    } else if (resources.recording) {
      if (resources.silenceSince === 0) resources.silenceSince = now;
      else if (now - resources.silenceSince >= thresholds.silenceMs) {
        resources.silenceSince = 0;
        finalizeUtterance(resources);
        return;
      }
    }
    // Bound memory while idle; an in-progress utterance's indices must stay valid.
    if (resources.utteranceStart === null && resources.pcmChunks.length > PREROLL_CHUNKS + 1) {
      resources.pcmChunks.splice(0, resources.pcmChunks.length - PREROLL_CHUNKS);
    }
  }, [finalizeUtterance, onSpeakingChange, resetMic]);

  const start = useCallback(async () => {
    if (resourcesRef.current) return;
    if (!navigator.mediaDevices?.getUserMedia || !window.isSecureContext) {
      setError("Voice chat requires a supported browser on HTTPS with microphone access.");
      return;
    }
    setState("connecting");
    setError("");
    try {
      const preferences = await api<AssistantPreferences>("/preferences");
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
      });
      const playback = document.createElement("audio");
      playback.setAttribute("playsinline", "");
      const resources: VoiceResources = {
        stream: mic, chunks: [], pcmChunks: [], utteranceStart: null, playback, preferences,
        manual: preferences.noiseMode === "push_to_talk",
        muted: false, recording: false, speaking: false, busy: false, silenceSince: 0, generation: 0,
      };
      resourcesRef.current = resources;
      setManual(resources.manual);
      resetMic(resources);

      if (!resources.manual) {
        const audioCtx = new AudioContext();
        const source = audioCtx.createMediaStreamSource(mic);
        // ScriptProcessorNode is deprecated but universally supported; it's the
        // simplest way to get continuous raw PCM without a separate worklet module.
        const scriptNode = audioCtx.createScriptProcessor(PCM_BUFFER_SIZE, 1, 1);
        const silentGain = audioCtx.createGain();
        silentGain.gain.value = 0; // never play the mic back out the speakers
        scriptNode.onaudioprocess = (event) => {
          handlePcmChunk(resources, new Float32Array(event.inputBuffer.getChannelData(0)));
        };
        source.connect(scriptNode);
        scriptNode.connect(silentGain);
        silentGain.connect(audioCtx.destination);
        resources.audioCtx = audioCtx;
        resources.scriptNode = scriptNode;
        resources.silentGain = silentGain;
      }
      setState("connected");
    } catch (err) {
      if (resourcesRef.current) { resourcesRef.current.stream.getTracks().forEach(t => t.stop()); resourcesRef.current = null; }
      if (err instanceof AuthenticationRequiredError) { onSessionExpired(); setState("idle"); }
      else { setError(friendlyError(err)); setState("idle"); }
    }
  }, [handlePcmChunk, onSessionExpired, resetMic]);

  function toggleMic() {
    const current = resourcesRef.current;
    if (!current) return;
    const next = !microphoneMuted;
    current.muted = next;
    if (next && current.recording) { if (current.manual) endRecording(current); else finalizeUtterance(current); }
    resetMic(current);
    setMicrophoneMuted(next);
  }

  function interrupt() {
    const current = resourcesRef.current;
    if (!current) return;
    current.generation++;
    current.playback.pause();
    current.speaking = false;
    resetMic(current);
    onSpeakingChange(false);
  }

  function beginTalk() {
    const current = resourcesRef.current;
    if (!manual || !current || current.muted || current.busy || current.recording) return;
    interrupt();
    beginRecording(current);
    setHolding(true);
  }
  function endTalk() {
    const current = resourcesRef.current;
    if (!current) return;
    endRecording(current);
    setHolding(false);
  }

  function toggleSpeaker() {
    const next = !speakerMuted;
    speakerMutedRef.current = next;
    if (resourcesRef.current) resourcesRef.current.playback.muted = next;
    setSpeakerMuted(next);
  }

  return (
    <section className="voice-panel" aria-label="Voice conversation">
      <div className="voice-heading">
        <div><strong>Talk to MONIQUE</strong><span>Self-hosted speech, OpenAI reasoning · {voiceExecution ? "spoken SSH execution armed" : !executionEnabled ? "planning only" : podId ? "start voice to operate the selected pod" : "select one pod to arm SSH"}</span></div>
        <span className={"voice-status " + state} aria-live="polite">
          {state === "idle" ? "Offline" : state === "connecting" ? "Connecting…" : microphoneMuted ? "Microphone muted" : busy ? "Thinking…" : manual ? (holding ? "Listening" : "Push to talk") : "Listening"}
        </span>
      </div>
      <div className="voice-buttons">
        {state === "idle"
          ? <button type="button" className="primary" onClick={() => void start()}>🎙 Start voice conversation</button>
          : <button type="button" className="secondary" onClick={stop}>■ End voice conversation</button>}
        {state === "connected" && <>
          <button type="button" className="secondary" onClick={interrupt}>Interrupt MONIQUE</button>
          {manual && <button type="button" className="primary" disabled={microphoneMuted || busy} aria-pressed={holding}
            onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); beginTalk(); }}
            onPointerUp={endTalk} onPointerCancel={endTalk} onLostPointerCapture={endTalk}
            onKeyDown={e => { if ((e.key === " " || e.key === "Enter") && !e.repeat) { e.preventDefault(); beginTalk(); } }}
            onKeyUp={e => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); endTalk(); } }}
            onBlur={endTalk}>{holding ? "Listening — release to send" : "Hold to talk"}</button>}
          <button type="button" className="secondary" onClick={toggleMic} aria-pressed={microphoneMuted}>
            {microphoneMuted ? "Unmute microphone" : "Mute microphone"}
          </button>
          <button type="button" className="secondary" onClick={toggleSpeaker} aria-pressed={speakerMuted}>
            {speakerMuted ? "Enable speaker" : "Mute speaker"}
          </button>
        </>}
      </div>
      {error && <p className="voice-error" role="alert">{error}</p>}
      <p className="voice-privacy">Microphone access requires your permission and stops when you leave Chat, hide this tab, or end the session. Voice audio is processed by MONIQUE's self-hosted speech engines, never by a third party; your request is still reasoned about by OpenAI. {voiceExecution ? ("Spoken requests run real SSH commands on the selected pod; " + (trustOnFirstUse ? "the host key is pinned automatically on first connection" : "the host fingerprint must be pinned first") + " and every command is logged.") : "No server commands are executed."}</p>
    </section>
  );
}
