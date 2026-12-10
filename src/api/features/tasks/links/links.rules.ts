// The direction rules of a link, pure. A pair is stored ONCE, in the canonical direction of its
// kind, and each side reads it under the name that makes sense from where it stands: for `B` of an
// `A BLOCKS B`, the same row is `BLOCKED_BY A`. Mirroring every link into two rows is what
// makes pairs drift apart and duplicate.

export const CANONICAL_LINK_KINDS = [
  "RELATED",
  "SUBTASK_OF",
  "BLOCKS",
  "PRECEDES",
  "DUPLICATE_OF",
  "COPIED_FROM",
  "REFERENCES",
] as const;

export type CanonicalLinkKind = (typeof CANONICAL_LINK_KINDS)[number];

// NOTE: The spelling of each directional kind from its `to` side. RELATED has none: it is its own
// inverse.
export const INVERSE_LINK_KINDS = {
  SUBTASK_OF: "PARENT_OF",
  BLOCKS: "BLOCKED_BY",
  PRECEDES: "FOLLOWS",
  DUPLICATE_OF: "DUPLICATED_BY",
  COPIED_FROM: "COPIED_TO",
  REFERENCES: "REFERENCED_BY",
} as const satisfies Record<Exclude<CanonicalLinkKind, "RELATED">, string>;

export type InverseLinkKind =
  (typeof INVERSE_LINK_KINDS)[keyof typeof INVERSE_LINK_KINDS];

export type LinkKindInput = CanonicalLinkKind | InverseLinkKind;

export const LINK_KIND_INPUTS: readonly LinkKindInput[] = [
  ...CANONICAL_LINK_KINDS,
  ...Object.values(INVERSE_LINK_KINDS),
];

const CANONICAL_OF_INVERSE = new Map<string, CanonicalLinkKind>(
  Object.entries(INVERSE_LINK_KINDS).map(([canonical, inverse]) => [
    inverse,
    canonical as CanonicalLinkKind,
  ]),
);

export type LinkRule = "self_link" | "cycle";

export class LinkRuleError extends Error {
  constructor(readonly rule: LinkRule) {
    super(`link rule violated: ${rule}`);
    this.name = "LinkRuleError";
  }
}

export interface CanonicalLink {
  fromId: bigint;
  toId: bigint;
  kind: CanonicalLinkKind;
}

// NOTE: What `from --kind--> to`, as the caller wrote it, is stored as. An inverse spelling swaps
// the sides; RELATED goes from the smaller id, which is what makes `A RELATED B` and `B RELATED A`
// the same row under the unique index.
export function canonicalLink(
  fromId: bigint,
  toId: bigint,
  kind: LinkKindInput,
): CanonicalLink {
  if (fromId === toId) throw new LinkRuleError("self_link");
  if (kind === "RELATED") {
    return fromId < toId
      ? { fromId, toId, kind }
      : { fromId: toId, toId: fromId, kind };
  }
  const canonical = CANONICAL_OF_INVERSE.get(kind);
  if (canonical) return { fromId: toId, toId: fromId, kind: canonical };
  return { fromId, toId, kind: kind as CanonicalLinkKind };
}

// NOTE: A stored row as `taskId` sees it. For RELATED `direction` only says which side the row was
// stored from; the name is the same from both.
export function linkFromSide(
  row: CanonicalLink,
  taskId: bigint,
): { kind: LinkKindInput; direction: "out" | "in"; otherId: bigint } {
  if (row.fromId === taskId) {
    return { kind: row.kind, direction: "out", otherId: row.toId };
  }
  return {
    kind: row.kind === "RELATED" ? "RELATED" : INVERSE_LINK_KINDS[row.kind],
    direction: "in",
    otherId: row.fromId,
  };
}
