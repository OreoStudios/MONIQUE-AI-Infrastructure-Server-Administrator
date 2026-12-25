import { useCallback, useEffect, useRef, useState } from "react";
import { api, speakText, transcribeAudio, AuthenticationRequiredError, type AssistantPreferences } from "./api";
import { microphoneEnabled, vadThresholds } from "./voicePolicy";

type VoiceState = "idle" | "connecting" | "connected";

type VoiceResources = {
  stream: MediaStream;
  recorder?: MediaRecorder;
  chunks: Blob[];
  audioCtx?: AudioContext;
  analyser?: AnalyserNode;
  vadFrame?: number;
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

function rms(data: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    const v = (data[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / data.length);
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
      if (current.vadFrame !== undefined) cancelAnimationFrame(current.vadFrame);
      if (current.recorder && current.recorder.state !== "inactive") current.recorder.stop();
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
    if (blob.size < 2000) return; // too short to be real speech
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

  const beginRecording = useCallback((resources: VoiceResources) => {
    if (resources.recording || resources.busy) return;
    resources.chunks = [];
    const recorder = new MediaRecorder(resources.stream);
    recorder.ondataavailable = (e) => { if (e.data.size > 0) resources.chunks.push(e.data); };
    recorder.onstop = () => {
      const blob = new Blob(resources.chunks, { type: recorder.mimeType || "audio/webm" });
      resources.chunks = [];
      void handleUtterance(resources, blob);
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

  const runVad = useCallback((resources: VoiceResources) => {
    if (resourcesRef.current !== resources || !resources.analyser) return;
    const data = new Uint8Array(resources.analyser.fftSize);
    const thresholds = vadThresholds(resources.preferences.noiseMode);
    const tick = () => {
      if (resourcesRef.current !== resources || !resources.analyser) return;
      resources.analyser.getByteTimeDomainData(data);
      const level = rms(data);
      const now = Date.now();
      if (level >= thresholds.speechRms) {
        resources.silenceSince = 0;
        if (!resources.muted && !resources.recording && !resources.busy) {
          if (resources.speaking && resources.preferences.allowInterruptions) {
            resources.generation++;
            resources.playback.pause();
            resources.speaking = false;
            onSpeakingChange(false);
          }
          if (!resources.speaking) beginRecording(resources);
        }
      } else if (resources.recording) {
        if (resources.silenceSince === 0) resources.silenceSince = now;
        else if (now - resources.silenceSince >= thresholds.silenceMs) {
          resources.silenceSince = 0;
          endRecording(resources);
        }
      }
      resources.vadFrame = requestAnimationFrame(tick);
    };
    resources.vadFrame = requestAnimationFrame(tick);
  }, [beginRecording, endRecording, onSpeakingChange]);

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
        stream: mic, chunks: [], playback, preferences,
        manual: preferences.noiseMode === "push_to_talk",
        muted: false, recording: false, speaking: false, busy: false, silenceSince: 0, generation: 0,
      };
      resourcesRef.current = resources;
      setManual(resources.manual);
      resetMic(resources);

      if (!resources.manual) {
        const audioCtx = new AudioContext();
        const source = audioCtx.createMediaStreamSource(mic);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);
        resources.audioCtx = audioCtx;
        resources.analyser = analyser;
        runVad(resources);
      }
      setState("connected");
    } catch (err) {
      if (resourcesRef.current) { resourcesRef.current.stream.getTracks().forEach(t => t.stop()); resourcesRef.current = null; }
      if (err instanceof AuthenticationRequiredError) { onSessionExpired(); setState("idle"); }
      else { setError(friendlyError(err)); setState("idle"); }
    }
  }, [onSessionExpired, resetMic, runVad]);

  function toggleMic() {
    const current = resourcesRef.current;
    if (!current) return;
    const next = !microphoneMuted;
    current.muted = next;
    if (next && current.recording) endRecording(current);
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
