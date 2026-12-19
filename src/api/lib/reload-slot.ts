// NOTE: fazer-ai/projects#1254, from fullstack-master#769 (docs/hot-reload.md). `bun --hot`, what `bun dev` runs, evaluates every module again in the
// same process on each change, and `import.meta.hot` is undefined there, so nothing tells the previous
// evaluation to let go. A pool, a connection or a timer kept in a module variable would
// stay open behind the new one on every reload. A slot keeps it on globalThis, where the next
// evaluation of the same module finds it and releases it before making its own. In production the
// module is evaluated once, so the slot holds the one resource and releases nothing on its own.

type Held = { value: unknown; release: (value: unknown) => unknown };
type Entry = { owner: symbol; held?: Held };

const SLOTS = Symbol.for("projects.reload-slots");

function entries(): Map<string, Entry> {
  const store = globalThis as { [SLOTS]?: Map<string, Entry> };
  store[SLOTS] ??= new Map();
  return store[SLOTS];
}

function run(held: Held): unknown {
  try {
    const out = held.release(held.value);
    // NOTE: a release that fails (a pool already closed) has nothing left to free; awaited by a
    // caller of `release()` it still rejects there.
    if (out instanceof Promise) out.catch(() => {});
    return out;
  } catch {
    return undefined;
  }
}

export interface ReloadSlot<T> {
  // NOTE: keeps `value` as what this slot holds, releasing what it held before. Called from an
  // evaluation a reload has already replaced (a timer of the old code firing late), it releases
  // `value` at once instead, so the stale code cannot take the slot back from the current one.
  hold(value: T): T;
  // NOTE: releases what the slot holds, if this evaluation still owns it. Returns what the release
  // function returned (the promise of a disconnect), or undefined when there was nothing to release.
  release(): unknown;
}

// NOTE: call once per resource, at the top level of the module that owns it: the call itself releases
// what the previous evaluation of the module left under `key`.
export function reloadSlot<T>(
  key: string,
  release: (value: T) => unknown,
): ReloadSlot<T> {
  const map = entries();
  const owner = Symbol(key);
  const previous = map.get(key);
  map.set(key, { owner });
  if (previous?.held) run(previous.held);
  const mine = () => {
    const entry = map.get(key);
    return entry?.owner === owner ? entry : null;
  };
  return {
    hold(value) {
      const own: Held = {
        value,
        release: release as (value: unknown) => unknown,
      };
      const entry = mine();
      if (!entry) {
        run(own);
        return value;
      }
      const before = entry.held;
      entry.held = own;
      if (before && before.value !== value) run(before);
      return value;
    },
    release() {
      const entry = mine();
      const held = entry?.held;
      if (!entry || !held) return undefined;
      entry.held = undefined;
      return run(held);
    },
  };
}
