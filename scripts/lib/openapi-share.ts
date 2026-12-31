// The published documents repeat the same answers (a 401, a 404, a 503) on nearly every route, so a
// response that more than one operation gives is written once, under `components.responses`, and each
// operation points at it (fazer-ai/projects#1651, docs/openapi.md, "The size of the two files").
// Runs on the rendered documents, after every text has been checked where it was declared.

import type { OpenApiDoc } from "./openapi-normalize";

type Responses = Record<string, unknown>;
type Slot = { responses: Responses; status: string; at: string };

const isObj = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function slotsOf(doc: OpenApiDoc): Map<string, Slot> {
  const slots = new Map<string, Slot>();
  for (const [path, item] of Object.entries(isObj(doc.paths) ? doc.paths : {}))
    for (const [method, operation] of Object.entries(isObj(item) ? item : {}))
      if (isObj(operation) && isObj(operation.responses))
        for (const status of Object.keys(operation.responses))
          slots.set(`${method} ${path} ${status}`, {
            responses: operation.responses,
            status,
            at: `${method} ${path}`,
          });
  return slots;
}

// NOTE: the name comes from the English response alone, its first words and a hash of the whole of it, so
// it is the same in both documents and no other route can change it.
function nameOf(response: unknown, content: string): string {
  const description = isObj(response) ? response.description : undefined;
  const words = (typeof description === "string" ? description : "")
    .split(/[^A-Za-z0-9 ]/)[0]
    ?.split(" ")
    .filter(Boolean)
    .slice(0, 4)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");
  const hash = new Bun.CryptoHasher("sha256").update(content).digest("hex");
  return `${words || "Response"}_${hash.slice(0, 10)}`;
}

// NOTE: `translated` is the other locale's document of the same routes. Two responses equal in English
// and different there cannot share a component, so it throws instead of publishing one text for both.
export function shareResponses(
  english: OpenApiDoc,
  translated?: OpenApiDoc,
): void {
  const slots = slotsOf(english);
  const other = translated && slotsOf(translated);
  const groups = new Map<string, string[]>();
  for (const [where, { responses, status }] of slots) {
    const response = responses[status];
    if (isObj(response) && response.$ref !== undefined) continue;
    const content = JSON.stringify(response);
    groups.set(content, [...(groups.get(content) ?? []), where]);
  }
  const shared: [string, Slot[], Slot[]][] = [];
  for (const [content, places] of groups) {
    const own = places.map((where) => slots.get(where) as Slot);
    if (new Set(own.map((slot) => slot.at)).size < 2) continue;
    const theirs = other
      ? places.map((where) => {
          const slot = other.get(where);
          if (!slot)
            throw new Error(`openapi: ${where} is in only one document`);
          return slot;
        })
      : [];
    const texts = new Map(
      theirs.map((slot, i) => [
        JSON.stringify(slot.responses[slot.status]),
        places[i],
      ]),
    );
    if (texts.size > 1)
      throw new Error(
        `openapi: the same response in English has two translations: ${[...texts.values()].join(", ")}`,
      );
    shared.push([
      nameOf(own[0]?.responses[own[0].status], content),
      own,
      theirs,
    ]);
  }
  shared.sort(([a], [b]) => (a < b ? -1 : 1));
  const move = (doc: OpenApiDoc, side: 1 | 2) => {
    if (shared.length === 0) return;
    const responses: Responses = {};
    for (const entry of shared) {
      const [name] = entry;
      const [first] = entry[side];
      if (!first) continue;
      if (responses[name] !== undefined)
        throw new Error(`openapi: two shared responses named ${name}`);
      responses[name] = first.responses[first.status];
      for (const slot of entry[side])
        slot.responses[slot.status] = {
          $ref: `#/components/responses/${name}`,
        };
    }
    doc.components = {
      ...(isObj(doc.components) ? doc.components : {}),
      responses,
    };
  };
  move(english, 1);
  if (translated) move(translated, 2);
}
