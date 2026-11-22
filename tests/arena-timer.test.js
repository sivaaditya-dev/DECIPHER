'use strict';
/**
 * arena-timer.test.js — Unit Tests for modules/arena/pvp-timer.js
 * Decipher Language Learning Platform
 *
 * Uses jest.useFakeTimers() + vm.createContext() so timer intervals,
 * expiry penalties, and cleanup can be tested deterministically without waits.
 */

const fs   = require('fs');
const path = require('path');
const vm   = require('vm');

const rawCode = fs.readFileSync(
  path.resolve(__dirname, '../modules/arena/pvp-timer.js'), 'utf8'
).replace(/^export\s+/gm, '');

const wrappedCode = `(function() {
  ${rawCode}
  return { TURN_DURATION_MS, createTurnTimer };
})()`;

function loadTimerModule() {
  const sandbox = {
    Math,
    Number,
    Set,
    Date,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  };
  vm.createContext(sandbox);
  return vm.runInContext(wrappedCode, sandbox);
}

describe('pvp-timer.js — constants & initial state', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('TURN_DURATION_MS defaults to 45000 ms', () => {
    const { TURN_DURATION_MS } = loadTimerModule();
    expect(TURN_DURATION_MS).toBe(45000);
  });

  test('initial timer is inactive with full duration remaining', () => {
    const { createTurnTimer, TURN_DURATION_MS } = loadTimerModule();
    const timer = createTurnTimer();
    expect(timer.isActive()).toBe(false);
    expect(timer.remaining()).toBe(TURN_DURATION_MS);
  });

  test('accepts custom duration and tickInterval options', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 10000, tickInterval: 500 });
    expect(timer.remaining()).toBe(10000);
  });

  test('falls back to TURN_DURATION_MS when invalid duration is passed', () => {
    const { createTurnTimer, TURN_DURATION_MS } = loadTimerModule();
    expect(createTurnTimer({ duration: -50 }).remaining()).toBe(TURN_DURATION_MS);
    expect(createTurnTimer({ duration: 'bad' }).remaining()).toBe(TURN_DURATION_MS);
  });
});

describe('pvp-timer.js — start, ticks & expiry', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-22T10:00:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('start() marks timer as active', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 5000 });
    timer.start();
    expect(timer.isActive()).toBe(true);
    timer.stop();
  });

  test('onTick emits remaining, pct, and secondsLeft on each interval', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 5000, tickInterval: 1000 });
    const ticks = [];
    timer.onTick(payload => ticks.push(payload));

    timer.start();
    jest.advanceTimersByTime(3000);

    expect(ticks).toHaveLength(3);
    expect(ticks[0]).toEqual({ remaining: 4000, pct: 0.8, secondsLeft: 4 });
    expect(ticks[1]).toEqual({ remaining: 3000, pct: 0.6, secondsLeft: 3 });
    expect(ticks[2]).toEqual({ remaining: 2000, pct: 0.4, secondsLeft: 2 });
    timer.stop();
  });

  test('supports multiple onTick listeners', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 4000, tickInterval: 1000 });
    const cb1 = jest.fn();
    const cb2 = jest.fn();
    timer.onTick(cb1);
    timer.onTick(cb2);

    timer.start();
    jest.advanceTimersByTime(2000);

    expect(cb1).toHaveBeenCalledTimes(2);
    expect(cb2).toHaveBeenCalledTimes(2);
    timer.stop();
  });

  test('onExpire fires exactly once when duration elapses', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 3000, tickInterval: 1000 });
    const onExpire = jest.fn();
    timer.onExpire(onExpire);

    timer.start();
    jest.advanceTimersByTime(2999);
    expect(onExpire).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(timer.isActive()).toBe(false);
    expect(timer.remaining()).toBe(0);
  });

  test('default 45s timer expires at 45000 ms', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer();
    const onExpire = jest.fn();
    timer.onExpire(onExpire);

    timer.start();
    jest.advanceTimersByTime(44000);
    expect(onExpire).not.toHaveBeenCalled();
    expect(timer.isActive()).toBe(true);

    jest.advanceTimersByTime(1000);
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(timer.isActive()).toBe(false);
  });

  test('supports multiple onExpire listeners', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 2000, tickInterval: 1000 });
    const e1 = jest.fn();
    const e2 = jest.fn();
    timer.onExpire(e1);
    timer.onExpire(e2);

    timer.start();
    jest.advanceTimersByTime(2000);

    expect(e1).toHaveBeenCalledTimes(1);
    expect(e2).toHaveBeenCalledTimes(1);
  });

  test('no further ticks fire after timer expires', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 3000, tickInterval: 1000 });
    const onTick = jest.fn();
    timer.onTick(onTick);

    timer.start();
    jest.advanceTimersByTime(10000);
    expect(onTick.mock.calls.length).toBeLessThanOrEqual(3);
  });
});

describe('pvp-timer.js — stop, reset & resilience', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-22T10:00:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('stop() halts ticks and prevents expiry', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 5000, tickInterval: 1000 });
    const onExpire = jest.fn();
    const onTick = jest.fn();
    timer.onExpire(onExpire);
    timer.onTick(onTick);

    timer.start();
    jest.advanceTimersByTime(2000);
    timer.stop();
    expect(timer.isActive()).toBe(false);
    expect(timer.remaining()).toBe(3000);

    jest.advanceTimersByTime(5000);
    expect(onExpire).not.toHaveBeenCalled();
    expect(onTick).toHaveBeenCalledTimes(2);
  });

  test('stop() is a safe no-op when already stopped', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 5000 });
    expect(() => timer.stop()).not.toThrow();
    expect(timer.remaining()).toBe(5000);
  });

  test('reset() stops countdown and restores full duration', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 6000, tickInterval: 1000 });
    const onExpire = jest.fn();
    timer.onExpire(onExpire);

    timer.start();
    jest.advanceTimersByTime(4000);
    timer.reset();

    expect(timer.isActive()).toBe(false);
    expect(timer.remaining()).toBe(6000);

    jest.advanceTimersByTime(10000);
    expect(onExpire).not.toHaveBeenCalled();
  });

  test('calling start() again restarts countdown from full duration', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 4000, tickInterval: 1000 });
    const onExpire = jest.fn();
    timer.onExpire(onExpire);

    timer.start();
    jest.advanceTimersByTime(3000);
    timer.start(); // restart for new turn
    jest.advanceTimersByTime(3000);
    expect(onExpire).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1000);
    expect(onExpire).toHaveBeenCalledTimes(1);
  });

  test('ignores non-function callbacks passed to onTick / onExpire', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 2000, tickInterval: 1000 });
    expect(() => {
      timer.onTick(null);
      timer.onTick('not-a-fn');
      timer.onExpire(undefined);
    }).not.toThrow();

    timer.start();
    jest.advanceTimersByTime(2000);
    expect(timer.isActive()).toBe(false);
  });

  test('throwing tick listener does not crash countdown or sibling listeners', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 2000, tickInterval: 1000 });
    const goodTick = jest.fn();
    const onExpire = jest.fn();

    timer.onTick(() => { throw new Error('UI crash'); });
    timer.onTick(goodTick);
    timer.onExpire(onExpire);

    timer.start();
    jest.advanceTimersByTime(2000);

    expect(goodTick).toHaveBeenCalled();
    expect(onExpire).toHaveBeenCalledTimes(1);
  });

  test('throwing expire listener does not prevent subsequent expire listeners', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 1000, tickInterval: 500 });
    const secondExpire = jest.fn();

    timer.onExpire(() => { throw new Error('boom'); });
    timer.onExpire(secondExpire);

    timer.start();
    jest.advanceTimersByTime(1000);
    expect(secondExpire).toHaveBeenCalledTimes(1);
  });

  test('two independent timers do not interfere with each other', () => {
    const { createTurnTimer } = loadTimerModule();
    const t1 = createTurnTimer({ duration: 2000, tickInterval: 1000 });
    const t2 = createTurnTimer({ duration: 5000, tickInterval: 1000 });
    const e1 = jest.fn();
    const e2 = jest.fn();
    t1.onExpire(e1);
    t2.onExpire(e2);

    t1.start();
    t2.start();
    jest.advanceTimersByTime(2000);
    expect(e1).toHaveBeenCalledTimes(1);
    expect(e2).not.toHaveBeenCalled();

    t2.stop();
    expect(t2.remaining()).toBe(3000);
  });

  test('pct decreases monotonically from near 1.0 down to 0', () => {
    const { createTurnTimer } = loadTimerModule();
    const timer = createTurnTimer({ duration: 3000, tickInterval: 1000 });
    const pcts = [];
    timer.onTick(({ pct }) => pcts.push(pct));

    timer.start();
    jest.advanceTimersByTime(3000);

    expect(pcts.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < pcts.length; i++) {
      expect(pcts[i]).toBeLessThanOrEqual(pcts[i - 1]);
    }
    expect(timer.remaining()).toBe(0);
  });
});
