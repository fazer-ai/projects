import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

// NOTE: The importers read someone's live workspace, so the only way out to the network is the
// source's own client, which sends GET only (docs/portability.md 5.2). This fails naming any other
// file of an importer that reaches for the network.
const ROOT = "src/shared/portability";
const CLIENTS = new Set([
  `${ROOT}/trello/client.ts`,
  `${ROOT}/clickup/client.ts`,
  `${ROOT}/asana/client.ts`,
]);
const IMPORTERS = ["trello", "clickup", "asana"];
const NETWORK = [
  /\bfetch\s*\(/,
  /\bBun\.fetch\b/,
  /\bXMLHttpRequest\b/,
  /\bWebSocket\b/,
  /\bBun\.connect\b/,
  /["']node:(https?|net|tls|http2|dgram)["']/,
  /\bfrom\s+["'](https?|net|tls|undici|axios|node-fetch)["']/,
];

export function fenceViolations(
  files: { path: string; text: string }[],
): string[] {
  return files.flatMap(({ path, text }) => {
    if (CLIENTS.has(path)) return [];
    const hits = NETWORK.filter((pattern) => pattern.test(text));
    return hits.length
      ? [`${path} reaches the network (${hits.map(String).join(", ")})`]
      : [];
  });
}

async function importerFiles() {
  const files: { path: string; text: string }[] = [];
  for (const dir of IMPORTERS) {
    for await (const path of new Glob(`${ROOT}/${dir}/**/*.ts`).scan(".")) {
      files.push({ path, text: await Bun.file(path).text() });
    }
  }
  return files;
}

describe("the importers' way out to the network", () => {
  test("is their client and nothing else", async () => {
    const files = await importerFiles();
    expect(files.some((f) => f.path.endsWith("trello/parse.ts"))).toBe(true);
    expect(files.some((f) => f.path.endsWith("clickup/parse.ts"))).toBe(true);
    expect(files.some((f) => f.path.endsWith("asana/parse.ts"))).toBe(true);
    expect(fenceViolations(files)).toEqual([]);
  });

  test("a direct fetch, an http import or a WebSocket elsewhere is caught", () => {
    expect(
      fenceViolations([
        { path: `${ROOT}/trello/reader.ts`, text: "await fetch(url)" },
        {
          path: `${ROOT}/trello/other.ts`,
          text: 'import { get } from "node:https";',
        },
        { path: `${ROOT}/trello/socket.ts`, text: "new WebSocket(u)" },
        { path: `${ROOT}/trello/client.ts`, text: "await fetch(url)" },
        { path: `${ROOT}/trello/clean.ts`, text: "client.get(path)" },
        { path: `${ROOT}/clickup/reader.ts`, text: "await fetch(url)" },
        { path: `${ROOT}/clickup/client.ts`, text: "await fetch(url)" },
        { path: `${ROOT}/asana/reader.ts`, text: "await fetch(url)" },
        { path: `${ROOT}/asana/client.ts`, text: "await fetch(url)" },
      ]),
    ).toHaveLength(5);
  });
});
