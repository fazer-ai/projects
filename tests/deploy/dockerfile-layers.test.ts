import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

// NOTE: the release workflow stamps the tag into package.json, so a `bun install` that reads the
// context's package.json reruns on every release and ships node_modules again. These pins keep the
// install steps on the version-normalized manifest and the release image on the production install.
const ROOT = resolve(import.meta.dir, "../..");

async function stages(): Promise<Map<string, string[]>> {
  const dockerfile = await Bun.file(join(ROOT, "Dockerfile")).text();
  const out = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of dockerfile.split("\n")) {
    const from = line.match(/^FROM \S+(?: AS (\S+))?$/);
    if (from) {
      current = [];
      out.set(from[1] ?? `#${out.size}`, current);
    } else if (current) {
      current.push(line);
    }
  }
  return out;
}

describe("Dockerfile layers", () => {
  test("every bun install reads the normalized manifest, never the context's package.json", async () => {
    const installs = [...(await stages())].filter(([, lines]) =>
      lines.some((l) => /^RUN bun install\b/.test(l)),
    );
    expect(installs.map(([name]) => name).sort()).toEqual([
      "build",
      "prod-deps",
    ]);
    for (const [, lines] of installs) {
      const copy = lines.indexOf(
        "COPY --from=manifest /app/package.json /app/bun.lock ./",
      );
      expect(copy).toBeGreaterThanOrEqual(0);
      expect(copy).toBeLessThan(
        lines.findIndex((l) => /^RUN bun install\b/.test(l)),
      );
      expect(lines.some((l) => /^COPY (?!--from).*package\.json/.test(l))).toBe(
        false,
      );
    }
  });

  test("the manifest stage pins the version and drops husky's prepare", async () => {
    const manifest = (await stages()).get("manifest") ?? [];
    expect(manifest).toContain("COPY package.json bun.lock ./");
    const rewrite = manifest.find((l) => /^RUN bun -e /.test(l)) ?? "";
    expect(rewrite).toContain('p.version = "0.0.0"');
    expect(rewrite).toContain("delete p.scripts?.prepare");
  });

  test("the release image carries the production install, not the build's", async () => {
    const release = (await stages()).get("release") ?? [];
    expect(release).toContain(
      "COPY --from=prod-deps /app/node_modules node_modules",
    );
    expect(
      release.some((l) => /^COPY --from=build .*node_modules/.test(l)),
    ).toBe(false);
  });
});
