import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// NOTE: biome-plugins/no-raw-radix-popover.grit, through the real Biome (fazer-ai/projects#1252). A
// popover built from Radix's own parts stayed open in the top left corner when its trigger left the
// page or stopped being shown (the notification bell, seen by the verifier). Probes are written into
// src/client (where the rule applies) and into scripts/ (where it does not).

const ROOT = join(import.meta.dir, "../..");
const RUN = `.probe-raw-popover-${process.pid}`;
const INSIDE = `src/client/${RUN}`;
const OUTSIDE = `scripts/${RUN}`;
const MARK = "Import the popover parts from";

const SAMPLES: Record<string, [string, number]> = {
  "namespace.ts": [
    'import * as P from "@radix-ui/react-popover";\nexport const x = P;\n',
    1,
  ],
  "named.ts": [
    'import { Root } from "@radix-ui/react-popover";\nexport const x = Root;\n',
    1,
  ],
  "re-export-all.ts": ['export * from "@radix-ui/react-popover";\n', 1],
  "re-export-named.ts": [
    'export { Root } from "@radix-ui/react-popover";\n',
    1,
  ],
  "dynamic.ts": [
    'export const f = () => import("@radix-ui/react-popover");\n',
    1,
  ],
  "watched.ts": [
    'import * as P from "@/client/components/RadixPopover";\nexport const x = P;\n',
    0,
  ],
  "plain-string.ts": ['export const s = "@radix-ui/react-popover";\n', 0],
};

const files: Record<string, string> = {};
for (const [name, [body]] of Object.entries(SAMPLES)) {
  files[`${INSIDE}/${name}`] = body;
  files[`${OUTSIDE}/${name}`] = body;
}

let hits = new Map<string, number>();

beforeAll(() => {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(ROOT, path, ".."), { recursive: true });
    writeFileSync(join(ROOT, path), body);
  }
  const run = Bun.spawnSync({
    cmd: [
      "bun",
      "biome",
      "lint",
      "--only=plugin",
      "--max-diagnostics=none",
      "--reporter=github",
      ...Object.keys(files),
    ],
    cwd: ROOT,
  });
  hits = new Map();
  for (const line of run.stdout.toString().split("\n")) {
    const m = line.match(/file=([^,]+),.*::(.*)$/);
    if (!m?.[1] || !m[2]?.startsWith(MARK)) continue;
    const file = m[1].startsWith(ROOT) ? m[1].slice(ROOT.length + 1) : m[1];
    hits.set(file, (hits.get(file) ?? 0) + 1);
  }
});

afterAll(() => {
  for (const dir of [INSIDE, OUTSIDE]) {
    rmSync(join(ROOT, dir), { recursive: true, force: true });
  }
});

const of = (path: string) => hits.get(path) ?? 0;

test.each(Object.entries(SAMPLES).map(([name, [, count]]) => [name, count]))(
  "%s is reported %i time(s)",
  (name, count) => {
    expect(of(`${INSIDE}/${name}`)).toBe(count as number);
  },
);

test("outside src/client the rule does not apply", () => {
  for (const name of Object.keys(SAMPLES))
    expect(of(`${OUTSIDE}/${name}`)).toBe(0);
});
