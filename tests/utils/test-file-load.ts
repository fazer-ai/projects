import { plugin } from "bun";

type Listener = (path: string) => void;

const listeners: Listener[] = [];

// NOTE: the one per-file hook a preload has. Bun loads each test file when its turn comes, after the
// previous file's afterAll and before the file's own code and its beforeAll (measured on Bun 1.4.2,
// with --randomize too), so an `onLoad` for test files runs once per file at that point. Only the
// first plugin whose `onLoad` filter matches a path is called (measured: of two, the second never
// ran), so every preload that needs the hook subscribes here instead of registering its own.
export function onTestFileLoad(listener: Listener): void {
  if (listeners.length === 0) {
    plugin({
      name: "test-file-load",
      setup(build) {
        // NOTE: `.fixture.ts` too: the guards' own fixtures run as test files of a child `bun test`.
        build.onLoad({ filter: /\.(test|fixture)\.tsx?$/ }, async (args) => {
          for (const listen of listeners) listen(args.path);
          return {
            contents: await Bun.file(args.path).text(),
            loader: args.path.endsWith(".tsx") ? "tsx" : "ts",
          };
        });
      },
    });
  }
  listeners.push(listener);
}
