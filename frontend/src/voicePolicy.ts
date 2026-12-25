export function microphoneEnabled(p: { muted: boolean; manual: boolean; pressed: boolean; talking: boolean; allowInterruptions: boolean }) {
  return !p.muted && (p.manual ? p.pressed : (!p.talking || p.allowInterruptions));
}

/** Voice-activity detector thresholds for auto (non-push-to-talk) listening modes. */
export function vadThresholds(noiseMode: string) {
  return noiseMode === "noisy"
    ? { speechRms: 0.06, silenceMs: 900 }
    : { speechRms: 0.02, silenceMs: 700 };
}
