'use strict';
/**
 * arena-gc.test.js — Unit Tests for Room GC in modules/arena/matchmaking.js
 * Decipher Language Learning Platform
 *
 * Pattern: vm.createContext() + jest.useFakeTimers() for deterministic sweep testing.
 */

const fs   = require('fs');
const path = require('path');
const vm   = require('vm');

const rawCode = fs.readFileSync(
  path.resolve(__dirname, '../modules/arena/matchmaking.js'), 'utf8'
).replace(/^export\s+/gm, '');

const wrappedCode = `(function() {
  ${rawCode}
  return {
    ROOM_EXPIRY_MS, ROOM_STALE_AFTER_MS,
    createRoom, joinRoom, getRoom, closeRoom,
    getRoomCount, startRoomGC, stopRoomGC,
  };
})()`;

function loadMatchmakingModule() {
  const sandbox = {
    Math,
    console,
    Date,
    Map,
    Set,
    setTimeout: () => ({ unref: () => {} }), // Isolate room-creation auto-expiry so GC is tested directly
    clearTimeout,
    setInterval,
    clearInterval,
    Infinity,
    NaN,
    isNaN,
  };
  vm.createContext(sandbox);
  return vm.runInContext(wrappedCode, sandbox);
}

describe('matchmaking.js — Room GC constants & counts', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-25T11:00:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('ROOM_STALE_AFTER_MS is 30 minutes (1800000 ms)', () => {
    const { ROOM_STALE_AFTER_MS } = loadMatchmakingModule();
    expect(ROOM_STALE_AFTER_MS).toBe(30 * 60 * 1000);
  });

  test('getRoomCount starts at 0 and increments when rooms are created', () => {
    const { getRoomCount, createRoom } = loadMatchmakingModule();
    expect(getRoomCount()).toBe(0);
    createRoom('u1', 1200);
    expect(getRoomCount()).toBe(1);
    createRoom('u2', 1300);
    expect(getRoomCount()).toBe(2);
  });

  test('startRoomGC returns a timer handle and stopRoomGC stops it cleanly', () => {
    const { startRoomGC, stopRoomGC } = loadMatchmakingModule();
    const handle = startRoomGC(60_000);
    expect(handle).toBeDefined();
    expect(() => stopRoomGC(handle)).not.toThrow();
  });

  test('stopRoomGC handles null and undefined safely', () => {
    const { stopRoomGC } = loadMatchmakingModule();
    expect(() => stopRoomGC(null)).not.toThrow();
    expect(() => stopRoomGC(undefined)).not.toThrow();
  });
});

describe('matchmaking.js — Room GC sweep behaviour', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-25T11:00:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('does not delete freshly created rooms before 30 minutes', () => {
    const { createRoom, getRoom, getRoomCount, startRoomGC, stopRoomGC } = loadMatchmakingModule();
    const room = createRoom('host-fresh', 1200);
    const gc = startRoomGC(5 * 60 * 1000);

    jest.advanceTimersByTime(25 * 60 * 1000);
    expect(getRoomCount()).toBe(1);
    expect(getRoom(room.code)).toBeDefined();
    stopRoomGC(gc);
  });

  test('deletes waiting rooms older than ROOM_STALE_AFTER_MS (30 min)', () => {
    const { createRoom, getRoom, getRoomCount, startRoomGC, stopRoomGC } = loadMatchmakingModule();
    const room = createRoom('host-stale', 1200);
    const gc = startRoomGC(5 * 60 * 1000);

    jest.advanceTimersByTime(35 * 60 * 1000);
    expect(getRoomCount()).toBe(0);
    expect(getRoom(room.code)).toBeUndefined();
    stopRoomGC(gc);
  });

  test('deletes ready (non-active) rooms older than 30 minutes', () => {
    const { createRoom, joinRoom, getRoom, startRoomGC, stopRoomGC } = loadMatchmakingModule();
    const room = createRoom('host-ready', 1200);
    joinRoom(room.code, 'guest-ready', 1200);
    expect(room.status).toBe('ready');

    const gc = startRoomGC(60_000);
    jest.advanceTimersByTime(31 * 60 * 1000);
    expect(getRoom(room.code)).toBeUndefined();
    stopRoomGC(gc);
  });

  test('deletes finished rooms older than 30 minutes', () => {
    const { createRoom, closeRoom, getRoom, startRoomGC, stopRoomGC } = loadMatchmakingModule();
    const room = createRoom('host-fin', 1200);
    closeRoom(room.code);
    expect(room.status).toBe('finished');

    const gc = startRoomGC(60_000);
    jest.advanceTimersByTime(31 * 60 * 1000);
    expect(getRoom(room.code)).toBeUndefined();
    stopRoomGC(gc);
  });

  test('preserves active rooms even after 30 minutes', () => {
    const { createRoom, joinRoom, getRoom, getRoomCount, startRoomGC, stopRoomGC } = loadMatchmakingModule();
    const room = createRoom('host-active', 1200);
    joinRoom(room.code, 'guest-active', 1200);
    room.status = 'active';

    const gc = startRoomGC(5 * 60 * 1000);
    jest.advanceTimersByTime(60 * 60 * 1000);
    expect(getRoomCount()).toBe(1);
    expect(getRoom(room.code)).toBeDefined();
    stopRoomGC(gc);
  });

  test('mixed batch: sweeps stale rooms while keeping fresh and active rooms', () => {
    const { createRoom, getRoom, getRoomCount, startRoomGC, stopRoomGC } = loadMatchmakingModule();

    const oldWaiting = createRoom('old-wait', 1200);
    const oldActive  = createRoom('old-act', 1300);
    oldActive.status = 'active';

    // Advance 20 minutes then create a fresh room
    jest.advanceTimersByTime(20 * 60 * 1000);
    const freshWaiting = createRoom('fresh-wait', 1250);

    const gc = startRoomGC(5 * 60 * 1000);
    // Advance another 15 minutes: total 35 min for old*, 15 min for fresh*
    jest.advanceTimersByTime(15 * 60 * 1000);

    expect(getRoom(oldWaiting.code)).toBeUndefined();
    expect(getRoom(oldActive.code)).toBeDefined();
    expect(getRoom(freshWaiting.code)).toBeDefined();
    expect(getRoomCount()).toBe(2);
    stopRoomGC(gc);
  });

  test('custom intervalMs triggers sweep at expected cadence', () => {
    const { createRoom, getRoomCount, startRoomGC, stopRoomGC } = loadMatchmakingModule();
    createRoom('old-1', 1200);

    // Move clock forward 31 minutes BEFORE starting GC
    jest.advanceTimersByTime(31 * 60 * 1000);
    const gc = startRoomGC(10_000);

    jest.advanceTimersByTime(9_999);
    expect(getRoomCount()).toBe(1);

    jest.advanceTimersByTime(1);
    expect(getRoomCount()).toBe(0);
    stopRoomGC(gc);
  });

  test('GC stops sweeping after stopRoomGC is called', () => {
    const { createRoom, getRoomCount, startRoomGC, stopRoomGC } = loadMatchmakingModule();
    const gc = startRoomGC(60_000);
    stopRoomGC(gc);

    createRoom('no-sweep', 1200);
    jest.advanceTimersByTime(45 * 60 * 1000);
    expect(getRoomCount()).toBe(1);
  });

  test('handles empty rooms Map across multiple sweeps without error', () => {
    const { getRoomCount, startRoomGC, stopRoomGC } = loadMatchmakingModule();
    const gc = startRoomGC(60_000);
    expect(() => jest.advanceTimersByTime(5 * 60 * 1000)).not.toThrow();
    expect(getRoomCount()).toBe(0);
    stopRoomGC(gc);
  });

  test('sweep recovers rooms created strictly below cutoff timestamp', () => {
    const { createRoom, getRoom, ROOM_STALE_AFTER_MS, startRoomGC, stopRoomGC } = loadMatchmakingModule();
    const r = createRoom('cutoff-test', 1200);
    const gc = startRoomGC(1000);

    jest.advanceTimersByTime(ROOM_STALE_AFTER_MS);
    // Exact boundary: createdAt === cutoff -> not strictly less than cutoff
    expect(getRoom(r.code)).toBeDefined();

    jest.advanceTimersByTime(1000);
    // Now createdAt < cutoff -> deleted
    expect(getRoom(r.code)).toBeUndefined();
    stopRoomGC(gc);
  });

  test('default intervalMs sweeps at 5 minutes when omitted', () => {
    const { createRoom, getRoomCount, startRoomGC, stopRoomGC } = loadMatchmakingModule();
    createRoom('default-int', 1200);
    const gc = startRoomGC();

    jest.advanceTimersByTime(34 * 60 * 1000);
    expect(getRoomCount()).toBe(1);

    jest.advanceTimersByTime(60 * 1000); // 35 min tick fires sweep
    expect(getRoomCount()).toBe(0);
    stopRoomGC(gc);
  });
});
