import test from 'node:test';
import assert from 'node:assert/strict';

function isGroupSessionStale(startedAt: Date, activeParticipantCount: number, nowMs = Date.now()): boolean {
  const twoHoursMs = 2 * 60 * 60 * 1000;
  return nowMs - startedAt.getTime() > twoHoursMs || activeParticipantCount === 0;
}

function canManageGroupSettings(role: 'OWNER' | 'ADMIN' | 'MEMBER'): boolean {
  return role === 'OWNER' || role === 'ADMIN';
}

test('isGroupSessionStale returns true when session is older than 2 hours', () => {
  const now = Date.now();
  const threeHoursAgo = new Date(now - 3 * 60 * 60 * 1000);
  assert.equal(isGroupSessionStale(threeHoursAgo, 2, now), true);
});

test('isGroupSessionStale returns true when 0 active participants remain', () => {
  const now = Date.now();
  const fiveMinutesAgo = new Date(now - 5 * 60 * 1000);
  assert.equal(isGroupSessionStale(fiveMinutesAgo, 0, now), true);
});

test('isGroupSessionStale returns false for recent active session with participants', () => {
  const now = Date.now();
  const fiveMinutesAgo = new Date(now - 5 * 60 * 1000);
  assert.equal(isGroupSessionStale(fiveMinutesAgo, 3, now), false);
});

test('canManageGroupSettings enforces OWNER/ADMIN authorization', () => {
  assert.equal(canManageGroupSettings('OWNER'), true);
  assert.equal(canManageGroupSettings('ADMIN'), true);
  assert.equal(canManageGroupSettings('MEMBER'), false);
});
