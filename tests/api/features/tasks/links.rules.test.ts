import { describe, expect, test } from "bun:test";
import {
  CANONICAL_LINK_KINDS,
  canonicalLink,
  INVERSE_LINK_KINDS,
  LINK_KIND_INPUTS,
  LinkRuleError,
  linkFromSide,
} from "@/api/features/tasks/links/links.rules";

describe("canonicalLink", () => {
  test("a canonical kind keeps its sides", () => {
    for (const kind of CANONICAL_LINK_KINDS) {
      if (kind === "RELATED") continue;
      expect(canonicalLink(7n, 3n, kind)).toEqual({
        fromId: 7n,
        toId: 3n,
        kind,
      });
    }
  });

  test("an inverse kind becomes its canonical kind with the sides swapped", () => {
    expect(canonicalLink(1n, 2n, "PARENT_OF")).toEqual({
      fromId: 2n,
      toId: 1n,
      kind: "SUBTASK_OF",
    });
    expect(canonicalLink(1n, 2n, "BLOCKED_BY")).toEqual({
      fromId: 2n,
      toId: 1n,
      kind: "BLOCKS",
    });
    expect(canonicalLink(1n, 2n, "FOLLOWS")).toEqual({
      fromId: 2n,
      toId: 1n,
      kind: "PRECEDES",
    });
    expect(canonicalLink(1n, 2n, "DUPLICATED_BY")).toEqual({
      fromId: 2n,
      toId: 1n,
      kind: "DUPLICATE_OF",
    });
    expect(canonicalLink(1n, 2n, "COPIED_TO")).toEqual({
      fromId: 2n,
      toId: 1n,
      kind: "COPIED_FROM",
    });
    expect(canonicalLink(1n, 2n, "REFERENCED_BY")).toEqual({
      fromId: 2n,
      toId: 1n,
      kind: "REFERENCES",
    });
  });

  test("RELATED is symmetric and always stored from the smaller id", () => {
    expect(canonicalLink(9n, 4n, "RELATED")).toEqual({
      fromId: 4n,
      toId: 9n,
      kind: "RELATED",
    });
    expect(canonicalLink(4n, 9n, "RELATED")).toEqual(
      canonicalLink(9n, 4n, "RELATED"),
    );
  });

  test("a link to itself is refused whatever the kind", () => {
    for (const kind of LINK_KIND_INPUTS) {
      expect(() => canonicalLink(5n, 5n, kind)).toThrow(LinkRuleError);
    }
  });

  test("the accepted spellings are the seven canonical kinds and their six inverses", () => {
    expect([...LINK_KIND_INPUTS].sort()).toEqual(
      [...CANONICAL_LINK_KINDS, ...Object.values(INVERSE_LINK_KINDS)].sort(),
    );
    expect(LINK_KIND_INPUTS).toHaveLength(13);
  });
});

describe("linkFromSide", () => {
  test("the from side reads the canonical name, outgoing", () => {
    expect(linkFromSide({ fromId: 1n, toId: 2n, kind: "BLOCKS" }, 1n)).toEqual({
      kind: "BLOCKS",
      direction: "out",
      otherId: 2n,
    });
  });

  test("the to side reads the inverse name, incoming", () => {
    expect(linkFromSide({ fromId: 1n, toId: 2n, kind: "BLOCKS" }, 2n)).toEqual({
      kind: "BLOCKED_BY",
      direction: "in",
      otherId: 1n,
    });
    expect(
      linkFromSide({ fromId: 1n, toId: 2n, kind: "SUBTASK_OF" }, 2n),
    ).toEqual({ kind: "PARENT_OF", direction: "in", otherId: 1n });
  });

  test("RELATED reads RELATED from both sides", () => {
    const row = { fromId: 1n, toId: 2n, kind: "RELATED" as const };
    expect(linkFromSide(row, 1n).kind).toBe("RELATED");
    expect(linkFromSide(row, 2n).kind).toBe("RELATED");
    expect(linkFromSide(row, 2n).otherId).toBe(1n);
  });

  test("writing a kind from one side and reading it back from that side gives the same kind", () => {
    for (const kind of LINK_KIND_INPUTS) {
      const row = canonicalLink(10n, 20n, kind);
      expect([kind, linkFromSide(row, 10n).kind]).toEqual([kind, kind]);
    }
  });
});
