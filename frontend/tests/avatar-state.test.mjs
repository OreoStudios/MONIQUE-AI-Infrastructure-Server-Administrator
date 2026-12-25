import test from 'node:test';
import assert from 'node:assert/strict';
import { avatarState, AVATAR_CLIPS } from '../src/avatarState.ts';

test('avatar state follows real audio playback only', () => {
  assert.equal(avatarState(false), 'idle');
  assert.equal(avatarState(true), 'speaking');
});

test('every avatar state has a matching clip', () => {
  assert.equal(AVATAR_CLIPS.idle, '/media/monique-idle.mp4');
  assert.equal(AVATAR_CLIPS.speaking, '/media/monique-speaking.mp4');
  for (const state of ['idle', 'speaking']) {
    assert.ok(AVATAR_CLIPS[state].startsWith('/media/'));
    assert.ok(AVATAR_CLIPS[state].endsWith('.mp4'));
  }
});
