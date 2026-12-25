import test from 'node:test';
import assert from 'node:assert/strict';
import { microphoneEnabled, vadThresholds } from '../src/voicePolicy.ts';

test('background noise cannot interrupt playback with interruptions off', () => {
  const p = { muted: false, manual: false, pressed: false, talking: true, allowInterruptions: false };
  assert.equal(microphoneEnabled(p), false);
  assert.equal(microphoneEnabled({ ...p, talking: false }), true);
  assert.equal(microphoneEnabled({ ...p, allowInterruptions: true }), true);
  assert.equal(microphoneEnabled({ ...p, muted: true, allowInterruptions: true }), false);
});
test('push to talk sends audio only while held and never overrides mute', () => {
  const p = { muted: false, manual: true, pressed: false, talking: false, allowInterruptions: true };
  assert.equal(microphoneEnabled(p), false);
  assert.equal(microphoneEnabled({ ...p, pressed: true }), true);
  assert.equal(microphoneEnabled({ ...p, pressed: true, muted: true }), false);
});
test('noisy mode is less sensitive and more patient than quiet mode', () => {
  const quiet = vadThresholds('quiet');
  const noisy = vadThresholds('noisy');
  assert.ok(noisy.speechRms > quiet.speechRms);
  assert.ok(noisy.silenceMs > quiet.silenceMs);
});
