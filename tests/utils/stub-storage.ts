// NOTE: fazer-ai/projects#609. Stubs a method of `localStorage` and hands back the restore. It stubs
// the INSTANCE, never `Storage.prototype`: happy-dom's `Storage` is a Proxy that, on the first read
// of a method, copies the prototype's function onto the instance, bound, and keeps it. A test that
// replaced `Storage.prototype.setItem` and was the first to call it left the stub on the instance
// for every later test of the process, and restoring the prototype in `finally` did not undo it
// (measured on happy-dom 21: 7 of 12 SidebarContext tests failed with seed 950218444). Assigning to
// the instance is a no-op through the Proxy's `set`, and so is bun's `spyOn`, so this defines the
// property, which the Proxy forwards, and puts the real one back the same way.
export function stubLocalStorage<
  K extends "setItem" | "getItem" | "removeItem",
>(method: K, impl: Storage[K]): () => void {
  const real = localStorage[method];
  Object.defineProperty(localStorage, method, {
    configurable: true,
    writable: true,
    value: impl,
  });
  return () => {
    Object.defineProperty(localStorage, method, {
      configurable: true,
      writable: true,
      value: real,
    });
  };
}
