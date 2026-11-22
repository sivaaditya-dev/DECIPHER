/**
 * pvp-timer.js — Per-Turn Countdown Timer for Lexicon Coliseum PvP
 * Decipher Language Learning Platform
 *
 * Provides a reusable, testable countdown timer for 45-second PvP turns.
 * Emits tick events every second and an expire event at zero.
 * Both setTimeout (expiry) and setInterval (ticks) are managed internally
 * and cleared on stop()/reset() so there are zero memory leaks.
 *
 * Designed for server-side use in Node.js (setInterval/setTimeout) but
 * works identically in browsers and under jest.useFakeTimers().
 *
 * Exports:
 *   createTurnTimer(opts)  → TurnTimer instance
 *   TURN_DURATION_MS       → 45000
 */

export const TURN_DURATION_MS = 45_000;
const DEFAULT_TICK_INTERVAL_MS = 1_000;

/**
 * @typedef {Object} TickPayload
 * @property {number} remaining  - Milliseconds remaining in the turn
 * @property {number} pct        - Fraction [0.0, 1.0] of time remaining
 * @property {number} secondsLeft - Integer seconds (ceil), for UI display
 */

/**
 * @typedef {Object} TurnTimer
 * @property {function(): void}            start      - Start or restart the timer
 * @property {function(): void}            stop       - Stop the timer (no expire)
 * @property {function(): void}            reset      - Stop and reset state to initial
 * @property {function(function): void}    onTick     - Register a tick callback
 * @property {function(function): void}    onExpire   - Register an expire callback
 * @property {function(): boolean}         isActive   - True while counting down
 * @property {function(): number}          remaining  - Current ms remaining
 */

/**
 * Creates a new per-turn countdown timer.
 *
 * @param {Object}  [opts]
 * @param {number}  [opts.duration=45000]      - Total turn duration in ms
 * @param {number}  [opts.tickInterval=1000]   - How often to fire tick callbacks
 * @returns {TurnTimer}
 */
export function createTurnTimer(opts = {}) {
  const duration     = Number(opts.duration)     > 0 ? Number(opts.duration)     : TURN_DURATION_MS;
  const tickInterval = Number(opts.tickInterval) > 0 ? Number(opts.tickInterval) : DEFAULT_TICK_INTERVAL_MS;

  let _remaining  = duration;
  let _active     = false;
  let _expireHandle  = null;
  let _tickHandle    = null;
  let _startedAt     = null;

  const _tickCbs  = new Set();
  const _expireCbs = new Set();

  /** Fire all registered tick callbacks. */
  function _fireTick() {
    // Recalculate from wall clock to stay accurate even under CPU load
    const elapsed   = Date.now() - _startedAt;
    _remaining = Math.max(0, duration - elapsed);
    const payload = {
      remaining:   _remaining,
      pct:         _remaining / duration,
      secondsLeft: Math.ceil(_remaining / 1000),
    };
    _tickCbs.forEach(cb => { try { cb(payload); } catch (_) {} });
  }

  /** Fire all registered expire callbacks. */
  function _fireExpire() {
    _remaining = 0;
    _active    = false;
    _expireCbs.forEach(cb => { try { cb(); } catch (_) {} });
  }

  /** Clear all internal handles. */
  function _clear() {
    if (_expireHandle !== null) {
      clearTimeout(_expireHandle);
      _expireHandle = null;
    }
    if (_tickHandle !== null) {
      clearInterval(_tickHandle);
      _tickHandle = null;
    }
  }

  return {
    /**
     * Starts the countdown from the current _remaining value.
     * Calling start() while already active restarts from full duration.
     */
    start() {
      _clear();
      _remaining  = duration;
      _startedAt  = Date.now();
      _active     = true;

      _tickHandle   = setInterval(_fireTick, tickInterval);
      _expireHandle = setTimeout(() => {
        _clear();
        _active = false;
        _fireExpire();
      }, duration);

      // Unref in Node.js so the timer doesn't keep the process alive
      if (_tickHandle?.unref)   _tickHandle.unref();
      if (_expireHandle?.unref) _expireHandle.unref();
    },

    /**
     * Stops the timer without firing the expire callback.
     * State is preserved — remaining() reflects time left at stop.
     */
    stop() {
      if (!_active) return;
      const elapsed = Date.now() - (_startedAt || Date.now());
      _remaining = Math.max(0, duration - elapsed);
      _active    = false;
      _clear();
    },

    /**
     * Stops the timer and resets remaining to the full duration.
     */
    reset() {
      _clear();
      _remaining = duration;
      _active    = false;
      _startedAt = null;
    },

    /**
     * Registers a callback fired every tickInterval ms.
     * @param {function(TickPayload): void} cb
     */
    onTick(cb) {
      if (typeof cb === 'function') _tickCbs.add(cb);
    },

    /**
     * Registers a callback fired when the timer expires.
     * @param {function(): void} cb
     */
    onExpire(cb) {
      if (typeof cb === 'function') _expireCbs.add(cb);
    },

    /** @returns {boolean} */
    isActive() { return _active; },

    /** @returns {number} Milliseconds remaining */
    remaining() { return _remaining; },
  };
}
