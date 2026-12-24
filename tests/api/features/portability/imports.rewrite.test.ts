import { describe, expect, test } from "bun:test";
import {
  type RewriteContext,
  rewriteImportedMarkdown,
} from "@/api/features/portability/imports.rewrite";

const context = (over: Partial<RewriteContext> = {}): RewriteContext => ({
  task: (n) => ({ "12": "3", "40": "41" })[n] ?? null,
  project: (n) => ({ "7": "2" })[n] ?? null,
  comment: (id) => ({ "900": "55" })[id] ?? null,
  attachment: (id) =>
    id === "300"
      ? { id: "77" }
      : id === "301"
        ? { name: "planta [v2].pdf" }
        : null,
  person: (h) => (h.toLowerCase() === "ana" ? "ana-b" : null),
  source: {
    origin: "https://old.example",
    slugs: ["time-a", "antigo"],
    slug: "time-a",
    ownsLegacyUrls: false,
  },
  destination: { origin: "https://new.example", slug: "time-b" },
  ...over,
});

const rewrite = (md: string, over?: Partial<RewriteContext>) =>
  rewriteImportedMarkdown(md, context(over));

describe("the rewrite of an imported markdown text (#948)", () => {
  test("references the archive brings get their new numbers, the rest become code", () => {
    expect(rewrite("ver #12 e ##7, e também #99 e ##8.")).toBe(
      "ver #3 e ##2, e também `time-a#99` e `time-a##8`.",
    );
  });

  test("nothing inside code, a fence or an address changes", () => {
    const md =
      "`#12` e\n\n```\n#12 @ana\n```\n\nhttps://example.com/#12 e issue#12 e &#12;";
    expect(rewrite(md)).toBe(md);
  });

  test("a mention of a mapped person gets their handle here, an unmapped one becomes code", () => {
    expect(rewrite("oi @ana e @bia.")).toBe("oi @ana-b e `@bia`.");
  });

  test("app links of the source, every form, become the destination's", () => {
    expect(
      rewrite(
        "[t](https://old.example/time-a/t/12#c-900) [p](/antigo/p/7) https://old.example/time-a/t/40",
      ),
    ).toBe(
      "[t](https://new.example/time-b/t/3#c-55) [p](/time-b/p/2) https://new.example/time-b/t/41",
    );
  });

  test("an app address typed with no scheme becomes the destination's, any other stays as typed", () => {
    const md =
      "old.example.com/time-a/t/40 e fazer.ai/time-a/t/40 ou **fazer.ai**";
    const over = {
      source: { ...context().source, origin: "https://old.example.com" },
    };
    expect(rewrite(md, over)).toBe(
      "https://new.example/time-b/t/41 e fazer.ai/time-a/t/40 ou **fazer.ai**",
    );
    // NOTE: and one that already is the destination's row is left as written.
    const here = "app.example.com/time-a/t/40";
    expect(
      rewrite(here, {
        task: (n) => n,
        source: { ...context().source, origin: "https://app.example.com" },
        destination: { origin: "https://app.example.com", slug: "time-a" },
      }),
    ).toBe(here);
  });

  test("a comment that did not come in drops its fragment, a task that did not stays a link to the source", () => {
    expect(
      rewrite(
        "[a](/time-a/t/12#c-1) [b](/time-a/t/99) [c](https://other.example/time-a/t/12) [d](https://old.example/time-a/t/99)",
      ),
    ).toBe(
      "[a](/time-b/t/3) [b](https://old.example/time-a/t/99) [c](https://other.example/time-a/t/12) [d](https://old.example/time-a/t/99)",
    );
  });

  test("on the same instance a path whose row did not come in already opens the source's, and a file that did not come in is named", () => {
    const same = {
      source: { ...context().source, origin: "https://new.example" },
    };
    expect(
      rewrite("[b](/time-a/t/99) [g](/api/v1/attachments/302/content)", same),
    ).toBe("[b](/time-a/t/99) `g` (anexo não importado)");
  });

  test("a code point that is none reads as the replacement character, and the marks around it still change", () => {
    expect(rewrite("&#1114112; e #12 e &#0; e @ana")).toBe(
      "&#1114112; e #3 e &#0; e @ana-b",
    );
  });

  test("a slugless address is the source's only when it owns the old links", () => {
    expect(rewrite("[x](/t/12)")).toBe("[x](/t/12)");
    expect(
      rewrite("[x](/t/12)", {
        source: { ...context().source, ownsLegacyUrls: true },
      }),
    ).toBe("[x](/time-b/t/3)");
  });

  test("attachment links follow the file, with the destination's selector, or become its name", () => {
    expect(
      rewrite(
        "![img](/api/v1/attachments/300/content?org=time-a) [f](/api/v1/attachments/301/content) [g](/api/v1/attachments/302/content)",
      ),
    ).toBe(
      "![img](/api/v1/attachments/77/content?org=time-b) `planta [v2].pdf` (anexo não importado) `g` (anexo não importado)",
    );
  });

  test("a file that did not come in is named in code, so its name is no reference or mention", () => {
    expect(
      rewrite("[f](/api/v1/attachments/301/content)", {
        attachment: () => ({ name: "#12 de @ana.pdf" }),
      }),
    ).toBe("`#12 de @ana.pdf` (anexo não importado)");
  });

  test("a file of the source the archive does not know is named by its link or image, with no address of the source, and another organization's file stays a link on the source's instance", () => {
    expect(
      rewrite(
        "[recibo.pdf](/api/v1/attachments/1/content?org=time-a) e ![foto.png](https://old.example/api/v1/attachments/2/content?org=antigo) e [x](/api/v1/attachments/3/content?org=outra) e ![](/api/v1/attachments/4/content)",
      ),
    ).toBe(
      "`recibo.pdf` (anexo não importado) e `foto.png` (anexo não importado) e [x](https://old.example/api/v1/attachments/3/content?org=outra) e `anexo` (anexo não importado)",
    );
  });

  test("a file whose name is not this row's to show is named by its link, and an address of another organization or of organization 1 is not the source's file", () => {
    expect(
      rewrite("[documento](/api/v1/attachments/301/content)", {
        attachment: () => ({ hidden: true }),
      }),
    ).toBe("`documento` (anexo não importado)");
    // NOTE: 301 is a file the archive left out, but this address names another organization's.
    expect(rewrite("[f](/api/v1/attachments/301/content?org=outra)")).toBe(
      "[f](https://old.example/api/v1/attachments/301/content?org=outra)",
    );
    // NOTE: with no `org`, a route other than content opens in organization 1.
    expect(rewrite("[t](/api/v1/attachments/300/text)")).toBe(
      "[t](https://old.example/api/v1/attachments/300/text)",
    );
    expect(
      rewrite("[t](/api/v1/attachments/300/text)", {
        source: { ...context().source, ownsLegacyUrls: true },
      }),
    ).toBe("[t](/api/v1/attachments/77/text)");
  });

  test("a content link the view does not scope to the page, or with an empty org, opens in organization 1", () => {
    expect(rewrite("[P](/api/v1/attachments/301/content#page=2)")).toBe(
      "[P](https://old.example/api/v1/attachments/301/content#page=2)",
    );
    expect(rewrite("[P](/api/v1/attachments/300/content?org=)")).toBe(
      "[P](https://old.example/api/v1/attachments/300/content?org=)",
    );
    const legacy = { source: { ...context().source, ownsLegacyUrls: true } };
    expect(rewrite("[P](/api/v1/attachments/300/content?org=)", legacy)).toBe(
      "[P](/api/v1/attachments/77/content?org=time-b)",
    );
  });

  test("a content link on the source's origin with no org is the page's, as the view strips the origin", () => {
    expect(
      rewrite("[P](https://old.example/api/v1/attachments/300/content)"),
    ).toBe("[P](https://new.example/api/v1/attachments/77/content)");
    expect(rewrite("[P](/api/v1/attachments/300/./content)")).toBe(
      "[P](/api/v1/attachments/77/content)",
    );
  });

  test("an escaped mark becomes code with its escape", () => {
    expect(rewrite("oi \\@bia e \\#99")).toBe("oi `@bia` e `time-a#99`");
  });

  test("a link to a comment of the same page follows the comment", () => {
    expect(rewrite("[r](#c-900) [x](#c-1) [y](#topo)")).toBe(
      "[r](#c-55) [x](#c-1) [y](#topo)",
    );
  });

  test("a reference inside a link's label is the link's text and stays", () => {
    expect(rewrite("[#12](https://example.com)")).toBe(
      "[#12](https://example.com)",
    );
  });

  test("a reference link's definition is remapped", () => {
    expect(rewrite("[t][1]\n\n[1]: /time-a/t/12")).toBe(
      "[t][1]\n\n[1]: /time-b/t/3",
    );
  });

  test("a definition of a file that did not come in keeps the source's address, on its instance", () => {
    expect(rewrite("![f][a]\n\n[a]: /api/v1/attachments/301/content")).toBe(
      "![f][a]\n\n[a]: https://old.example/api/v1/attachments/301/content",
    );
  });
});
