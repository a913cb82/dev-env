// Shared test-only helpers for deterministic globals and cleanup.
// None of these are loaded by the extension; tests require this file directly.

/** Save/restore process.stdout.columns without assuming it started undefined.
 *  stdout.columns is a TTY getter in interactive runs and absent when piped;
 *  restoring the original descriptor keeps both environments identical. */
function preserveColumns() {
  const target = process.stdout;
  const descriptor = Object.getOwnPropertyDescriptor(target, "columns");
  const initial = target.columns;
  return {
    initial,
    set(value) {
      Object.defineProperty(target, "columns", {
        value,
        configurable: true,
        writable: true,
      });
    },
    restore() {
      if (descriptor) {
        try {
          Object.defineProperty(target, "columns", descriptor);
          return;
        } catch {
          // Fall through to the value restore below.
        }
      }
      try {
        delete target.columns;
      } catch {
        // ignore
      }
      if (initial !== undefined) {
        try {
          Object.defineProperty(target, "columns", {
            value: initial,
            configurable: true,
            writable: true,
          });
        } catch {
          // ignore
        }
      }
    },
  };
}

/** Run fn with Date.now pinned to a fixed initial value. The callback gets
 *  the mutable clock so tests can advance time explicitly. Restores Date.now
 *  even when fn throws. */
async function withDateNow(initial, fn) {
  const clock = typeof initial === "object" && initial !== null
    ? initial
    : { value: initial };
  const realNow = Date.now;
  Date.now = () => clock.value;
  try {
    return await fn(clock);
  } finally {
    Date.now = realNow;
  }
}

/** Run fn with env overrides; undefined deletes the variable for the block.
 *  Restores every touched variable in finally, including originally unset. */
async function withEnv(overrides, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key)
      ? process.env[key]
      : undefined);
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Remove env keys for the whole test file while remembering the caller's
 *  originals; call the returned function at suite end to restore them. */
function takeEnv(keys) {
  const saved = new Map();
  for (const key of keys) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key)
      ? process.env[key]
      : undefined);
    delete process.env[key];
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/** One event-loop turn, for deterministic setImmediate-scheduled passes. */
const flushImmediate = () => new Promise((resolve) => setImmediate(resolve));

module.exports = { preserveColumns, withDateNow, withEnv, takeEnv, flushImmediate };
