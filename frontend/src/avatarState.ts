/**
 * MONIQUE's video portrait has one state per looping clip. Only "speaking" is driven
 * by anything today (real TTS audio actually playing), with everything else - idle,
 * listening, generating a response - collapsing to "idle". New states (e.g.
 * "listening", "thinking") can be added here plus a matching clip in
 * AVATAR_CLIPS/public/media without touching the crossfade mechanism itself.
 */
export type AvatarState = "idle" | "speaking";

export const AVATAR_CLIPS: Record<AvatarState, string> = {
  idle: "/media/monique-idle.mp4",
  speaking: "/media/monique-speaking.mp4",
};

/**
 * Derives the avatar's visual state from real audio playback only - never from
 * text/response generation being in flight - so the speaking clip never implies
 * MONIQUE is talking when she isn't actually producing audio.
 */
export function avatarState(speaking: boolean): AvatarState {
  return speaking ? "speaking" : "idle";
}
