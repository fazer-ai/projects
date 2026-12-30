import { afterAll, mock } from "bun:test";

// NOTE: Bun's `mock.module` is process-global and has no teardown (oven-sh/bun#11762): a stub
// registered by one file reaches every file that runs after it in the same `bun test` process, and
// under `--randomize` that is a different set of files on every seed (fazer-ai/projects#120). This
// is the one way a test file replaces a module. The stub is complete, because it spreads the real
// module and replaces only the exports named in `overrides`, and it is scoped to the file, because
// an `afterAll` at the file's top level hands the registry the real module back. Bun runs one test
// file at a time, so nothing else runs while the stub is in place.
//
// The real module is loaded with `import()`, not `require()`: for a package the two resolve to
// different builds (react-i18next's `main` is CommonJS, its `module` is ESM), and handing back the
// CommonJS copy would leave the app holding a second react-i18next instance.
//
// NOTE: since Bun 1.5 a module mocked for the first time in a file is evaluated again together with
// everything an earlier file had loaded on top of it. An `import` of app code above the stubs keeps the
// old copy while the page under test gets the new one, and the two do not share a context ("useToast must
// be used within ToastProvider"). So app code is imported below the stubs, with `await import()`
// (tests/stub-order-fence.test.ts).
const registerModuleMock = mock.module.bind(mock);
const reals = new Map<string, Record<string, unknown>>();

export async function stubModule(
  specifier: string,
  overrides: Record<string, unknown>,
): Promise<void> {
  if (specifier.startsWith(".")) {
    throw new Error(
      `stubModule("${specifier}"): use the "@/..." alias or a package name; a relative path would resolve against tests/utils/`,
    );
  }
  let real = reals.get(specifier);
  if (!real) {
    real = { ...((await import(specifier)) as Record<string, unknown>) };
    reals.set(specifier, real);
    const restore = real;
    afterAll(() => {
      registerModuleMock(specifier, () => restore);
      reals.delete(specifier);
    });
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (!(name in real)) {
      throw new Error(
        `stubModule("${specifier}"): the real module has no export "${name}"`,
      );
    }
    // NOTE: an override set to `undefined` is an export taken away, which is the incomplete stub this
    // helper exists to prevent; the verifier on #121 got `AuthProvider: undefined` through silently.
    if (value === undefined) {
      throw new Error(
        `stubModule("${specifier}"): the override for "${name}" is undefined; leave the export out to keep the real one`,
      );
    }
  }
  const stub = { ...real, ...overrides };
  registerModuleMock(specifier, () => stub);
}

// NOTE: Called from the preload, so it covers every `bun test` process. A direct `mock.module` call
// is a stub that outlives its file, whatever it replaces, a module of ours or a package, so it fails
// the file that makes it, before any test runs, instead of failing whichever file happens to run
// next on some seed.
export function forbidRawModuleMocks(): void {
  (mock as { module: unknown }).module = (specifier: string) => {
    throw new Error(
      `mock.module("${specifier}") leaks into every test file that runs after this one (oven-sh/bun#11762). Use stubModule from tests/utils/stub-module.ts, which hands the real module back when the file ends.`,
    );
  };
}
