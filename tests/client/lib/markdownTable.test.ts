/// <reference lib="dom" />

import { describe, expect, test } from "bun:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfm } from "micromark-extension-gfm";
import {
  blockInsertion,
  escapeMarkdownText,
  fillFrom,
  fitTable,
  isNumericCell,
  rowsFromHtml,
  rowsFromTsv,
  serializeTable,
  type TableAlign,
  tableAt,
  tableFromClipboard,
  tidyTable,
} from "@/client/lib/markdownTable";
import {
  autolinkLiteralLinks,
  autolinkLiteralSyntax,
} from "@/shared/autolinkLiteral";
import { extractMentionHandles, GFM_MDAST_EXTENSIONS } from "@/shared/markdown";
import {
  GROWTH_FACTOR,
  HANG_TEST_TIMEOUT_MS,
  LINEAR_GROWTH,
  measureGrowthInWorker,
} from "@/tests/utils/growth";
import { growthCases } from "./markdownTable-growth-cases";

// NOTE: fazer-ai/projects#523. The fixtures are clipboards captured from a real paste event in
// Chromium: Google Sheets' public sample sheet (A1:F6), and the first rows of a Wikipedia table
// whose header uses rowspan and colspan.
const fixture = (name: string) =>
  Bun.file(`${import.meta.dir}/../../fixtures/clipboard/${name}`).text();

describe("a clipboard from Google Sheets", () => {
  test("becomes the same table from its html and from its tab-separated text", async () => {
    const html = await fixture("google-sheets.html");
    const plain = await fixture("google-sheets.txt");
    const fromHtml = tableFromClipboard({ html, plain });
    const fromPlain = tableFromClipboard({ html: "", plain });
    expect(fromHtml?.rows).toEqual(fromPlain?.rows);
    expect(fromHtml?.rows.length).toBe(6);
    expect(fromHtml?.rows[0]).toEqual([
      "Student Name",
      "Gender",
      "Class Level",
      "Home State",
      "Major",
      "Extracurricular Activity",
    ]);
    expect(fromHtml?.rows[5]?.[0]).toBe("Benjamin");
  });
});

describe("a table copied from a web page", () => {
  test("keeps every column in line under a header with rowspan and colspan", async () => {
    const table = tableFromClipboard({
      html: await fixture("wikipedia-table.html"),
      plain: await fixture("wikipedia-table.txt"),
    });
    const rows = table?.rows ?? [];
    expect(new Set(rows.map((row) => row.length))).toEqual(new Set([13]));
    expect(rows[0]?.slice(3, 5)).toEqual(["City proper\\[b\\]", ""]);
    expect(rows[1]?.slice(0, 4)).toEqual(["", "", "", "Definition"]);
    const jakarta = rows.find((row) => row[0] === "Jakarta");
    expect(jakarta?.[4]).toBe("10,154,134");
    expect(jakarta?.[6]).toBe("15,292 \\[14\\]");
  });
});

describe("rowsFromHtml", () => {
  test("a table with text around it is not a table paste", () => {
    expect(
      rowsFromHtml("<p>Antes</p><table><tr><td>a</td><td>b</td></tr></table>"),
    ).toBeNull();
    expect(
      rowsFromHtml(
        "<table><tr><td>a</td></tr></table><table><tr><td>b</td></tr></table>",
      ),
    ).toBeNull();
  });

  test("a line break or a paragraph inside a cell becomes a space", () => {
    expect(
      rowsFromHtml(
        "<table><tr><td>linha 1<br>linha 2</td><td><p>um</p><p>dois</p></td></tr></table>",
      ),
    ).toEqual([["linha 1 linha 2", "um dois"]]);
    expect(
      rowsFromHtml(
        "<table><tr><td>um<div>dois</div>tres</td><td>a</td></tr></table>",
      ),
    ).toEqual([["um dois tres", "a"]]);
  });
});

describe("a copied table whose footer comes first in its source", () => {
  test("keeps the footer last, as the table draws it", () => {
    expect(
      rowsFromHtml(
        "<table><thead><tr><th>Item</th><th>Valor</th></tr></thead><tfoot><tr><td>Total</td><td>3</td></tr></tfoot><tbody><tr><td>a</td><td>1</td></tr><tr><td>b</td><td>2</td></tr></tbody></table>",
      ),
    ).toEqual([
      ["Item", "Valor"],
      ["a", "1"],
      ["b", "2"],
      ["Total", "3"],
    ]);
  });
});

describe("blocks inside a copied cell", () => {
  test("keep a gap from the text around them", () => {
    expect(
      rowsFromHtml(
        "<table><tr><td>12<pre>34</pre>56</td><td>a<blockquote>b</blockquote>c</td></tr></table>",
      ),
    ).toEqual([["12 34 56", "a b c"]]);
  });
});

describe("a table nested in a copied cell", () => {
  test("keeps its cells apart", () => {
    expect(
      rowsFromHtml(
        "<table><tr><td><table><tr><td>12</td><td>34</td></tr></table></td><td>b</td></tr></table>",
      ),
    ).toEqual([["12 34", "b"]]);
  });
});

describe("a copied table with a caption", () => {
  test("is left to the browser, so the caption is not lost", () => {
    expect(
      rowsFromHtml(
        "<table><caption>Custos (R$ mil)</caption><tr><td>a</td><td>b</td></tr></table>",
      ),
    ).toBeNull();
    expect(
      rowsFromHtml(
        "<table><caption> </caption><tr><td>a</td><td>b</td></tr></table>",
      ),
    ).toEqual([["a", "b"]]);
  });
});

describe("spans in a copied table", () => {
  test("a colspan past what HTML draws is clamped, so a huge or infinite one allocates nothing more", () => {
    const width = (span: string) =>
      rowsFromHtml(
        `<table><tr><td colspan="${span}">a</td></tr><tr><td>b</td></tr></table>`,
      )?.[0]?.length;
    expect(width("999999999")).toBe(1000);
    expect(width("Infinity")).toBe(1);
    expect(width("0")).toBe(1);
    expect(width("3")).toBe(3);
  });

  test("rowspan=0 spans the rest of its row group, so the next row keeps its columns", () => {
    expect(
      rowsFromHtml(
        '<table><tbody><tr><td rowspan="00">Grupo</td><td>A</td></tr><tr><td>B</td></tr></tbody><tfoot><tr><td>x</td><td>y</td></tr></tfoot></table>',
      ),
    ).toEqual([
      ["Grupo", "A"],
      ["", "B"],
      ["x", "y"],
    ]);
  });

  test("a rowspan past its row group ends there, so the body below keeps its columns", () => {
    expect(
      rowsFromHtml(
        '<table><thead><tr><th rowspan="2">A</th><th>B</th></tr></thead><tbody><tr><td>C</td><td>D</td></tr></tbody></table>',
      ),
    ).toEqual([
      ["A", "B"],
      ["C", "D"],
    ]);
  });
});

// NOTE: Codex r3 on #525. How the cost of a paste grows with its size, measured as in
// tests/shared/markdown.test.ts: a ratio of CPU time at n and 32n in a worker with a hang ceiling,
// and the exact result compared at both sizes.
describe("a paste costs in proportion to its size", () => {
  const casesModule = new URL(
    "./markdownTable-growth-cases.ts",
    import.meta.url,
  ).href;
  for (const [name, growthCase] of Object.entries(growthCases)) {
    test(
      name,
      async () => {
        const { ratio, outputs } = await measureGrowthInWorker(
          casesModule,
          name,
        );
        expect(ratio).toBeGreaterThan(LINEAR_GROWTH.min);
        expect(ratio).toBeLessThan(LINEAR_GROWTH.max);
        expect(outputs).toEqual([
          growthCase.expected(growthCase.size),
          growthCase.expected(growthCase.size * GROWTH_FACTOR),
        ]);
      },
      HANG_TEST_TIMEOUT_MS,
    );
  }
});

// NOTE: Codex r1 on #525. What a cell shows after the table is parsed the way the preview parses it.
function renderedCells(markdown: string): string[][] {
  const tree = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmTableFromMarkdown()],
  });
  type Node = { type: string; value?: string; children?: Node[] };
  const text = (node: Node): string =>
    node.type === "text" || node.type === "inlineCode"
      ? (node.value ?? "")
      : (node.children ?? []).map(text).join("");
  const table = (tree.children as Node[]).find((n) => n.type === "table");
  return (table?.children ?? []).map((row) => (row.children ?? []).map(text));
}

describe("an address in a pasted cell", () => {
  test("a markdown link typed in a cell stays text, only a bare address is left alone", () => {
    expect(escapeMarkdownText("[site](https://x.com/a_b)")).toBe(
      "\\[site\\](https://x.com/a_b)",
    );
  });

  test("with a broken bar in it, is left as typed like any other", () => {
    expect(escapeMarkdownText("https://x.com/my_file\u00a6")).toBe(
      "https://x.com/my_file\u00a6",
    );
  });

  test("is kept only where the cell as written still links it", () => {
    expect(escapeMarkdownText(">www.example.assim/_path_")).toBe(
      "\\>www.example.assim/\\_path\\_",
    );
    // NOTE: a bare domain still links after the escaped mark (fazer-ai/projects#1406).
    expect(escapeMarkdownText(">www.example.com/_path_")).toBe(
      "\\>www.example.com/_path_",
    );
  });

  test("with no scheme is kept like any other", () => {
    expect(escapeMarkdownText("fazer.ai/a_b_c e _d_")).toBe(
      "fazer.ai/a_b_c e \\_d\\_",
    );
    expect(escapeMarkdownText("fazer.ai/~.~")).toBe(
      "[fazer.ai/](<https://fazer.ai/>)\\~.\\~",
    );
    expect(escapeMarkdownText("data.store_id")).toBe("data.store\\_id");
    expect(escapeMarkdownText("nota_a.md")).toBe("nota\\_a.md");
    expect(escapeMarkdownText("site|fazer.ai/a_b")).toBe("site|fazer.ai/a_b");
    expect(escapeMarkdownText("fazer.ai:3000/~.~")).toBe(
      "[fazer.ai:3000/](<https://fazer.ai:3000/>)\\~.\\~",
    );
  });

  test("ends where the preview ends it, and what the autolink leaves out at its end stays as typed", () => {
    expect(escapeMarkdownText("(https://x.com/a_)")).toBe("(https://x.com/a_)");
    expect(escapeMarkdownText("(https://x.com/a_) e _b_")).toBe(
      "(https://x.com/a_) e \\_b\\_",
    );
    expect(escapeMarkdownText("_nota_ e snake_case")).toBe(
      "\\_nota\\_ e snake\\_case",
    );
    expect(escapeMarkdownText("Awww.x.com/_a/b")).toBe("Awww.x.com/\\_a/b");
    expect(escapeMarkdownText("xhttps://x.com/_a/b")).toBe(
      "xhttps://x.com/\\_a/b",
    );
    expect(escapeMarkdownText("(www.x.com/_a/b)")).toBe("(www.x.com/_a/b)");
    expect(escapeMarkdownText("(https://x.com/(a)_b)")).toBe(
      "(https://x.com/(a)_b)",
    );
  });
});

// NOTE: fazer-ai/projects#526. Read with the preview's own pipeline, literal autolinks included.
function previewCells(markdown: string) {
  const tree = fromMarkdown(markdown, {
    extensions: [gfm(), autolinkLiteralSyntax()],
    mdastExtensions: [...GFM_MDAST_EXTENSIONS, autolinkLiteralLinks()],
  });
  type Node = { type: string; value?: string; url?: string; children?: Node[] };
  const walk = (
    node: Node,
    cell: { text: string; links: string[]; struck: boolean },
  ) => {
    if (node.type === "text") cell.text += node.value ?? "";
    if (node.type === "link") cell.links.push(node.url ?? "");
    if (node.type === "delete") cell.struck = true;
    for (const child of node.children ?? []) walk(child, cell);
  };
  const table = (tree.children as Node[]).find((n) => n.type === "table");
  return (table?.children ?? []).flatMap((row) =>
    (row.children ?? []).map((node) => {
      const cell = { text: "", links: [] as string[], struck: false };
      walk(node, cell);
      return cell;
    }),
  );
}

describe("tildes after an address in a pasted cell", () => {
  // NOTE: the last two hold a second address that only reads as one before escaping, so the cell
  // is written over a second pass, which has to find the delimited address again.
  const cells = [
    "https://x.com/~.~",
    "www.x.com/`a`/~.~ e >www.y.com/_a_",
    "HTTPS://X.com/~.~ e >www.y.com/_a_",
    "www.x.com/a&copy;b\\c/~.~",
  ];
  const source = () =>
    serializeTable(
      tableFromClipboard({
        html: "",
        plain: `${cells.join("\t")}\n1\t2\t3\t4`,
      }) as never,
    );

  test("read as typed, link where the address alone does, and strike nothing through", () => {
    expect(previewCells(source()).slice(0, 4)).toEqual([
      { text: "https://x.com/~.~", links: ["https://x.com/"], struck: false },
      {
        text: "www.x.com/`a`/~.~ e >www.y.com/_a_",
        links: ["https://www.x.com/`a`/"],
        struck: false,
      },
      {
        text: "HTTPS://X.com/~.~ e >www.y.com/_a_",
        links: ["HTTPS://X.com/"],
        struck: false,
      },
      {
        text: "www.x.com/a&copy;b\\c/~.~",
        links: ["https://www.x.com/a&copy;b\\c/"],
        struck: false,
      },
    ]);
  });

  test("are left as typed after an address with an @, which a delimited link would read as a mention, a control character or a www with no domain", () => {
    for (const cell of ["https://x.com/@alice/~.~", "www.x.com/@bob/~.~"]) {
      expect(escapeMarkdownText(cell)).toBe(cell);
      expect(extractMentionHandles(escapeMarkdownText(cell))).toEqual([]);
    }
    expect(escapeMarkdownText("www./~.~")).toBe("www./~.~");
    expect(escapeMarkdownText("https://x.com/a\u0001b*~*")).toBe(
      "https://x.com/a\u0001b&ast;~&ast;",
    );
  });

  test("survive the grid writing the table back", () => {
    const written = source();
    const model = tableAt(written, 0)?.model;
    expect(model && serializeTable(model)).toBe(written);
  });
});

describe("a pasted cell reads back as it was typed", () => {
  test("a backslash before a pipe, html-looking text and markdown characters stay literal", () => {
    const literal = ["a\\|b", "<exemplo>", "*nota* [1] `x` ~y~ & z", "@ana"];
    const table = tableFromClipboard({
      html: "",
      plain: `${literal.join("\t")}\n1\t2\t3\t4`,
    });
    expect(renderedCells(serializeTable(table as never))[0]).toEqual(literal);
  });

  test("source that already escapes a pipe keeps a single escape", () => {
    expect(
      serializeTable({ rows: [["a\\|b", "c|d"]], aligns: [null, null] }),
    ).toBe("| a\\|b | c\\|d |\n| ---- | ---- |");
  });
});

describe("rowsFromTsv", () => {
  test("reads the quotes Sheets writes around a cell with a line break or a quote", () => {
    expect(rowsFromTsv('Nome\tNota\n"Ana\nMaria"\t"diz ""oi"""\n')).toEqual([
      ["Nome", "Nota"],
      ["Ana\nMaria", 'diz "oi"'],
    ]);
  });

  test("indented code is not a grid", () => {
    expect(rowsFromTsv("if (a) {\n\treturn b;\n}")).toBeNull();
    expect(rowsFromTsv("sem tabulação\noutra linha")).toBeNull();
  });
});

describe("line endings and quotes in a copied block", () => {
  test("a lone CR ends a row like LF and CRLF do", () => {
    const grid = [
      ["A", "B"],
      ["C", "D"],
    ];
    expect(rowsFromTsv("A\tB\rC\tD")).toEqual(grid);
    expect(rowsFromTsv("A\tB\r\nC\tD")).toEqual(grid);
  });

  test("a lone CR inside a quoted cell stays in that cell's line", () => {
    const model = tableFromClipboard({ html: "", plain: 'H\tV\r"a\rb"\tc' });
    expect(model && serializeTable(model).split("\n")).toHaveLength(3);
    expect(model?.rows[1]?.[0]).toBe("a b");
    expect(model && serializeTable(model)).toContain("| a b |");
  });

  test("a quote that never closes is not a table, so nothing after it is folded into a cell", () => {
    expect(rowsFromTsv('a\t"unterminated\nb\tc')).toBeNull();
    expect(rowsFromTsv('a\t"two\nlines"\nb\tc')).toEqual([
      ["a", "two\nlines"],
      ["b", "c"],
    ]);
  });
});

describe("merged cells that cover more than a table can hold", () => {
  test("are counted before they are laid out, and the paste is left to the browser", () => {
    const rows = (n: number) => "<tr><td>y</td></tr>".repeat(n);
    expect(
      rowsFromHtml(
        `<table><tr><td colspan="1000" rowspan="500">x</td></tr>${rows(499)}</table>`,
      ),
    ).toBeNull();
    expect(
      rowsFromHtml(
        `<table><tr>${'<td colspan="1000">x</td>'.repeat(10)}</tr>${rows(5_000)}</table>`,
      ),
    ).toBeNull();
    expect(
      rowsFromHtml(
        `<table><tr><td colspan="100" rowspan="10">x</td></tr>${rows(9)}</table>`,
      )?.[9]?.length,
    ).toBe(101);
  });
});

describe("tableFromClipboard", () => {
  test("one cell, or rich content that is not a table, pastes as the browser pastes it", () => {
    expect(tableFromClipboard({ html: "", plain: "só uma" })).toBeNull();
    expect(
      tableFromClipboard({
        html: "<table><tr><td>só uma</td></tr></table>",
        plain: "só uma",
      }),
    ).toBeNull();
    expect(
      tableFromClipboard({
        html: "<div>const a\t= 1;</div><div>const b\t= 2;</div>",
        plain: "const a\t= 1;\nconst b\t= 2;",
      }),
    ).toBeNull();
  });
});

describe("a cell with line breaks", () => {
  test("is read for addresses as the one line the table draws", () => {
    const model = tableFromClipboard({
      html: "",
      plain: 'Nota\tx\n"Note\n\n    https://example.com/my_file"\ty',
    });
    expect(model?.rows[1]?.[0]).toBe("Note https://example.com/my_file");
  });
});

describe("a paste past the room it has", () => {
  test("comes back unescaped, so no cell is parsed for addresses before it is refused", () => {
    const plain = "a_b\thttps://x.com\nc\td";
    expect(tableFromClipboard({ html: "", plain })?.rows[0]?.[0]).toBe("a\\_b");
    const past = tableFromClipboard({ html: "", plain }, 10);
    expect(past?.rows[0]?.[0]).toBe("a_b");
    expect(past && fitTable(past, 10)).toBeNull();
  });
});

describe("tidyTable", () => {
  test("drops blank rows and columns at the end, keeps a blank one in the middle", () => {
    expect(
      tidyTable([
        ["a", "", "c", ""],
        ["d", "", "f", ""],
        ["", "", "", ""],
      ]).rows,
    ).toEqual([
      ["a", "", "c"],
      ["d", "", "f"],
    ]);
  });

  test("reads an amount with one space where a spreadsheet puts one, and not a run of them", () => {
    for (const amount of [
      "R$ 1.800,50",
      "1 200,00",
      "12,5%",
      "-3",
      "$4.00",
      "1.200,00 €",
    ]) {
      expect(isNumericCell(amount)).toBe(true);
    }
    for (const text of ["1  200", "R$", "12 x", "27/10"]) {
      expect(isNumericCell(text)).toBe(false);
    }
  });

  test("right-aligns a column whose body is all amounts, whatever its header", () => {
    expect(
      tidyTable([
        ["Item", "Custo", "Prazo"],
        ["Copy", "R$ 1.200,00", "27/10"],
        ["Dev", "", "03/11"],
        ["Taxa", "12,5%", "hoje"],
      ]).aligns,
    ).toEqual([null, "right", null]);
  });
});

describe("serializeTable", () => {
  test("pads the source so it reads as a table, and escapes a pipe in a cell", () => {
    expect(
      serializeTable({
        rows: [
          ["Etapa", "Custo"],
          ["Briefing | inicial", "0"],
          ["Linha\nquebrada", "1.800"],
        ],
        aligns: [null, "right"],
      }),
    ).toBe(
      [
        "| Etapa               | Custo |",
        "| ------------------- | ----: |",
        "| Briefing \\| inicial |     0 |",
        "| Linha quebrada      | 1.800 |",
      ].join("\n"),
    );
  });

  test("writes each alignment in the delimiter row", () => {
    expect(
      serializeTable({
        rows: [["a", "b", "c", "d"]],
        aligns: ["left", "center", "right", null],
      }).split("\n")[1],
    ).toBe("| :-- | :-: | --: | --- |");
  });
});

describe("fitTable", () => {
  const model = {
    rows: [
      ["Etapa", "Custo"],
      ["Briefing", "1.200"],
      ["", "x".repeat(40)],
    ],
    aligns: [null, "right"] as TableAlign[],
  };

  test("writes the padded table when it fits, and counts its length exactly", () => {
    const padded = serializeTable(model);
    expect(fitTable(model, padded.length)).toBe(padded);
  });

  test("falls back to unpadded cells one character short, and to nothing when even that does not fit", () => {
    const padded = serializeTable(model);
    const compact = fitTable(model, padded.length - 1);
    expect(compact).toBe(
      [
        "| Etapa | Custo |",
        "| --- | --: |",
        "| Briefing | 1.200 |",
        `|  | ${"x".repeat(40)} |`,
      ].join("\n"),
    );
    expect(fitTable(model, (compact ?? "").length)).toBe(compact);
    expect(fitTable(model, (compact ?? "").length - 1)).toBeNull();
  });

  test("a long cell in a long column is refused before the padded source is built", () => {
    const rows = [
      ["a"],
      ["x".repeat(20_000)],
      ...Array.from({ length: 5_000 }, () => ["y"]),
    ];
    expect(fitTable({ rows, aligns: [null] }, 60_000)).not.toBeNull();
    expect(
      (fitTable({ rows, aligns: [null] }, 50_000) ?? "").length,
    ).toBeLessThanOrEqual(50_000);
    expect(fitTable({ rows, aligns: [null] }, 20_000)).toBeNull();
  });
});

describe("blockInsertion", () => {
  test("a table gets a blank line on each side, and never a third newline", () => {
    expect(blockInsertion("antes depois", 6, 6, "T")).toBe("\n\nT\n\n");
    expect(blockInsertion("antes\n", 6, 6, "T")).toBe("\nT");
    expect(blockInsertion("antes\n\n\n\ndepois", 7, 7, "T")).toBe("T");
    expect(blockInsertion("", 0, 0, "T")).toBe("T");
  });
});

// NOTE: fazer-ai/projects#524. The table under the caret, as the preview parses it.
describe("tableAt", () => {
  const doc = [
    "Antes",
    "",
    "| A | B \\| C | D |",
    "| :- | -: | :-: |",
    "| 1 | 2 |",
    "",
    "Depois",
  ].join("\n");

  test("finds the table around the caret with its cells, its alignment and its exact range", () => {
    const hit = tableAt(doc, doc.indexOf("| 1"));
    expect(hit?.model).toEqual({
      rows: [
        ["A", "B | C", "D"],
        ["1", "2", ""],
      ],
      aligns: ["left", "right", "center"],
    });
    expect(hit ? doc.slice(hit.start, hit.end) : null).toBe(
      doc.split("\n\n")[1] ?? "",
    );
    expect(tableAt(doc, 2)).toBeNull();
  });

  test("a pipe table in a fenced block, in a quote or a list, and a line of pipes are not tables to edit", () => {
    const fenced = "```\n| a | b |\n| - | - |\n```";
    expect(tableAt(fenced, 6)).toBeNull();
    const quoted = "> | a | b |\n> | - | - |\n> | 1 | 2 |";
    expect(tableAt(quoted, 4)).toBeNull();
    const listed = "- | a | b |\n  | - | - |";
    expect(tableAt(listed, 4)).toBeNull();
    expect(tableAt("a | b | c", 3)).toBeNull();
  });

  test("an escaped backslash before a pipe leaves the pipe a column, as GFM reads it", () => {
    const text = "| a \\\\| b |\n| - | - |\n| 1 | 2 |";
    expect(tableAt(text, 0)?.model?.rows).toEqual([
      ["a \\\\", "b"],
      ["1", "2"],
    ]);
  });

  test("a table with more cells than the caller can lay out is found with its range and no model", () => {
    const text = "| a | b | c | d |\n| - | - | - | - |\n| 1 |\n\nfim";
    expect(tableAt(text, 0, 8)?.model?.rows).toHaveLength(2);
    expect(tableAt(text, 0, 7)).toEqual({
      start: 0,
      end: text.indexOf("\n\nfim"),
      model: null,
    });
  });

  test("a no-break space before the first pipe is a cell, as GFM reads it, so no column is lost", () => {
    expect(
      tableAt("\u00a0| a |\n| - | - |\n| 1 | 2 |", 0)?.model?.rows,
    ).toEqual([
      ["\u00a0", "a"],
      ["1", "2"],
    ]);
  });

  test("after a leading byte order mark the range is the table's own source", () => {
    const table = "| a | b |\n| - | - |\n| 1 | 2 |";
    const text = `\uFEFFIntro\n\n${table}`;
    const hit = tableAt(text, text.indexOf("| 1"));
    expect(hit && text.slice(hit.start, hit.end)).toBe(table);
    expect(hit?.model?.rows).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  test("a cell's no-break spaces survive writing the table back", () => {
    const text = "| a | b |\n| - | - |\n| \u00a0A\u00a0 | 1 |";
    const hit = tableAt(text, 0);
    expect(hit?.model && serializeTable(hit.model)).toContain(
      "| \u00a0A\u00a0 |",
    );
  });

  test("lone CR line endings split the table into its rows", () => {
    expect(tableAt("| a | b |\r| - | - |\r| 1 | 2 |", 0)?.model?.rows).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  test("a one-column table with no pipe at all is found", () => {
    expect(tableAt("Header\n:---\nbody", 1)?.model).toEqual({
      rows: [["Header"], ["body"]],
      aligns: ["left"],
    });
  });

  test("writing the found table back gives the same source when nothing changed", () => {
    const text = "| Nome | Valor |\n| ---- | ----: |\n| a\\|b | 1 |";
    const hit = tableAt(text, 0);
    expect(hit?.model && serializeTable(hit.model)).toBe(
      "| Nome | Valor |\n| ---- | ----: |\n| a\\|b |     1 |",
    );
  });
});

describe("fillFrom", () => {
  test("a block fills from the cell, growing rows and columns, and keeps the rest", () => {
    expect(
      fillFrom(
        {
          rows: [
            ["h1", "h2"],
            ["a", "b"],
          ],
          aligns: ["right", null],
        },
        1,
        1,
        [
          ["x", "y"],
          ["z", ""],
        ],
      ),
    ).toEqual({
      rows: [
        ["h1", "h2", ""],
        ["a", "x", "y"],
        ["", "z", ""],
      ],
      aligns: ["right", null, null],
    });
  });
});
