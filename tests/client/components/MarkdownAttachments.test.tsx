/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { MarkdownEditor } from "@/client/components/MarkdownEditor";
import { MarkdownView } from "@/client/components/MarkdownView";
import { AttachmentViewerProvider } from "@/client/components/tasks/AttachmentViewer";

// NOTE: fazer-ai/projects#210. A file pasted into or dropped on a description or a comment becomes an
// attachment referenced by the app's URL: an image embedded (the view shows images of that route only),
// any other file a link the view draws as a file chip.

afterEach(cleanup);

type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;

describe("an attachment in markdown", () => {
  beforeEach(() => happyDom().setURL("http://localhost:3000/"));
  afterAll(() => happyDom().setURL("about:blank"));

  test("the app's own attachment route renders as an image; any other image stays a link", () => {
    render(
      <MarkdownView
        markdown={
          "![print](/api/v1/attachments/12/content)\n\n![fora](https://example.com/x.png)"
        }
      />,
    );
    const image = screen.getByRole("img", { name: "print" });
    expect(image.getAttribute("src")).toBe("/api/v1/attachments/12/content");
    expect(screen.queryByRole("img", { name: "fora" })).toBeNull();
    expect(
      screen.getByRole("link", { name: /^(Image|Imagem): fora$/ }),
    ).toBeInTheDocument();
  });

  test("a link named with an Object.prototype property as its extension still renders as a chip (Codex r22 on #234)", () => {
    render(
      <MarkdownView
        markdown={[
          "[notas.constructor](/api/v1/attachments/1/content)",
          "[notas.toString](/api/v1/attachments/2/content)",
          "[notas.\\_\\_proto\\_\\_](/api/v1/attachments/3/content)",
        ].join("\n\n")}
      />,
    );
    for (const name of [
      "notas.constructor",
      "notas.toString",
      "notas.__proto__",
    ]) {
      const chip = screen.getByRole("link", { name });
      expect(chip.hasAttribute("data-attachment-chip")).toBe(true);
      expect(chip.querySelector("svg[aria-hidden='true']")).not.toBeNull();
    }
  });

  test("a link to an attachment is a file chip with its kind's icon; any other link stays a plain link", () => {
    render(
      <MarkdownView
        markdown={
          "[nota.pdf](/api/v1/attachments/9/content) e [site](https://example.com/nota.pdf)"
        }
      />,
    );
    const chip = screen.getByRole("link", { name: "nota.pdf" });
    expect(chip.getAttribute("href")).toBe("/api/v1/attachments/9/content");
    expect(chip.hasAttribute("data-attachment-chip")).toBe(true);
    expect(chip.getAttribute("target")).toBe("_blank");
    expect(chip.querySelector("svg[aria-hidden='true']")).not.toBeNull();
    expect(chip.className.split(" ")).not.toContain("underline");
    const plain = screen.getByRole("link", { name: "site" });
    expect(plain.hasAttribute("data-attachment-chip")).toBe(false);
    expect(plain.querySelector("svg")).toBeNull();
  });
});

// NOTE: fazer-ai/projects#268. A pasted screenshot no longer takes the whole panel: it is capped to a
// height (20rem) and a width, keeping its aspect ratio, and opens full size in the viewer on click.
describe("an attachment image in a description or a comment", () => {
  beforeEach(() => happyDom().setURL("http://localhost:3000/"));
  afterAll(() => happyDom().setURL("about:blank"));

  test("is capped to 20rem high and the width of the text, with its aspect ratio kept", () => {
    render(
      <MarkdownView markdown="![print](/api/v1/attachments/12/content)" />,
    );
    const classes = screen
      .getByRole("img", { name: "print" })
      .className.split(" ");
    expect(classes).toContain("max-h-80");
    expect(classes).not.toContain("max-h-96");
    expect(classes).toContain("w-auto");
    expect(classes).toContain("h-auto");
    expect(classes).toContain("object-contain");
  });

  test("inside a task panel it opens full size in the viewer on click, with its download", async () => {
    render(
      <AttachmentViewerProvider>
        <MarkdownView markdown="![print.png](/api/v1/attachments/12/content)" />
      </AttachmentViewerProvider>,
      { wrapper: TooltipPrimitive.Provider },
    );
    const opener = screen.getByRole("button", { name: /print\.png/ });
    expect(screen.queryByRole("link", { name: /print/ })).toBeNull();
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog");
    const full = dialog.querySelector("img");
    expect(full?.getAttribute("src")).toBe("/api/v1/attachments/12/content");
    expect(dialog.querySelector("a[download]")?.getAttribute("href")).toBe(
      "/api/v1/attachments/12/content?download=1",
    );
  });

  for (const [label, markdown] of [
    ["no alt text", "![](/api/v1/attachments/12/content)"],
    ["a blank alt text", "![   ](/api/v1/attachments/12/content)"],
  ] as const) {
    test(`with ${label} it still has a name: on the control that opens it, on the viewer, on the image and in the header (Codex r2 on #291)`, async () => {
      render(
        <AttachmentViewerProvider>
          <MarkdownView markdown={markdown} />
        </AttachmentViewerProvider>,
        { wrapper: TooltipPrimitive.Provider },
      );
      const opener = screen.getByRole("button", {
        name: /^(Open|Abrir) (Untitled image|Imagem sem nome)$/,
      });
      fireEvent.click(opener);
      const dialog = await screen.findByRole("dialog", {
        name: /^(Untitled image|Imagem sem nome)$/,
      });
      expect(
        within(dialog).getByRole("img", {
          name: /^(Untitled image|Imagem sem nome)$/,
        }),
      ).toBeInTheDocument();
      expect(
        within(dialog).getByText(/^(Untitled image|Imagem sem nome)$/),
      ).toBeInTheDocument();
      // NOTE: no made-up file name for the download: an empty `download` keeps the name the content
      // route's Content-Disposition gives, which is the file's real one.
      expect(
        dialog.querySelector("a[download]")?.getAttribute("download"),
      ).toBe("");
    });
  }

  // NOTE: Codex r5 on #291. An image the author wrapped in a link follows the link, as on the web: no
  // viewer, its inline cap kept, one click doing one thing.
  test("wrapped in a link to a task, a click follows the link and opens no viewer, and the image keeps its cap", async () => {
    let path = "";
    function Where() {
      path = useLocation().pathname;
      return null;
    }
    render(
      <MemoryRouter initialEntries={["/t/1"]}>
        <Where />
        <AttachmentViewerProvider>
          <MarkdownView markdown="[![print](/api/v1/attachments/12/content)](/t/2)" />
        </AttachmentViewerProvider>
      </MemoryRouter>,
    );
    const image = screen.getByRole("img", { name: "print" });
    expect(image.className.split(" ")).toContain("max-h-80");
    expect(image.closest("button")).toBeNull();
    expect(screen.queryByRole("button", { name: /print/ })).toBeNull();
    expect(image.closest("a")?.getAttribute("href")).toBe("/t/2");
    fireEvent.click(image);
    await waitFor(() => expect(path).toBe("/t/2"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("an image inside a file chip is part of the chip: no control of its own and no link inside a link", () => {
    render(
      <AttachmentViewerProvider>
        <MarkdownView markdown="[![print](/api/v1/attachments/12/content)](/api/v1/attachments/2/content)" />
      </AttachmentViewerProvider>,
    );
    const image = screen.getByRole("img", { name: "print" });
    expect(image.closest("button")).toBeNull();
    const links = document.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe(
      "/api/v1/attachments/2/content",
    );
    expect(links[0]?.querySelector("a")).toBeNull();
  });

  test("outside a task panel, wrapped in a link, it is that link alone, never a link inside a link", () => {
    render(
      <MarkdownView markdown="[![print](/api/v1/attachments/12/content)](https://example.com/x)" />,
    );
    const links = document.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("https://example.com/x");
  });

  test("outside a task panel it stays a link to the file", () => {
    render(
      <MarkdownView markdown="![print](/api/v1/attachments/12/content)" />,
    );
    expect(screen.getByRole("link").getAttribute("href")).toBe(
      "/api/v1/attachments/12/content",
    );
  });
});

function Harness({
  onPasteFiles,
}: {
  onPasteFiles?: (files: File[]) => Promise<string[]>;
}) {
  const [value, setValue] = useState("antes depois");
  return (
    <>
      <MarkdownEditor
        label="Descrição"
        value={value}
        onChange={setValue}
        onPasteFiles={onPasteFiles}
        searchPeople={async () => []}
      />
      <output data-testid="value">{value}</output>
    </>
  );
}

function paste(
  target: HTMLElement,
  files: File[],
  text: Record<string, string> = {},
) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      files,
      getData: (type: string) => text[type] ?? "",
      types: [...Object.keys(text), "Files"],
    },
  });
  target.dispatchEvent(event);
  return event;
}

describe("pasting an image into the editor", () => {
  test("the image goes to the caller and its markdown lands where the caret was", async () => {
    const received: File[][] = [];
    render(
      <Harness
        onPasteFiles={async (files) => {
          received.push(files);
          return ["![tela.png](/api/v1/attachments/5/content)"];
        }}
      />,
    );
    const textarea = screen.getByRole("textbox", {
      name: "Descrição",
    }) as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(6, 6);
    const image = new File(["x"], "tela.png", { type: "image/png" });
    let event: Event | undefined;
    await act(async () => {
      event = paste(textarea, [image]);
    });
    expect(event?.defaultPrevented).toBe(true);
    await waitFor(() =>
      expect(screen.getByTestId("value").textContent).toBe(
        "antes ![tela.png](/api/v1/attachments/5/content)depois",
      ),
    );
    expect(received).toEqual([[image]]);
  });

  test("text, and any paste without the handler, is left to the browser", async () => {
    render(<Harness />);
    const textarea = screen.getByRole("textbox", { name: "Descrição" });
    const event = paste(textarea, [
      new File(["x"], "tela.png", { type: "image/png" }),
    ]);
    expect(event.defaultPrevented).toBe(false);
    cleanup();
    render(<Harness onPasteFiles={async () => ["nunca"]} />);
    const other = screen.getByRole("textbox", { name: "Descrição" });
    const textOnly = paste(other, []);
    expect(textOnly.defaultPrevented).toBe(false);
    fireEvent.change(other, { target: { value: "ok" } });
    expect(screen.getByTestId("value").textContent).toBe("ok");
  });

  test("two uploads finishing before the next render both land in the text", async () => {
    const pending: Array<(snippets: string[]) => void> = [];
    render(
      <Harness
        onPasteFiles={() =>
          new Promise<string[]>((resolve) => pending.push(resolve))
        }
      />,
    );
    const textarea = screen.getByRole("textbox", {
      name: "Descrição",
    }) as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(0, 0);
    await act(async () => {
      paste(textarea, [new File(["a"], "a.png", { type: "image/png" })]);
      paste(textarea, [new File(["b"], "b.png", { type: "image/png" })]);
    });
    expect(pending).toHaveLength(2);
    await act(async () => {
      pending[0]?.(["![a](/api/v1/attachments/1/content)"]);
      pending[1]?.(["![b](/api/v1/attachments/2/content)"]);
    });
    const value = screen.getByTestId("value").textContent ?? "";
    expect(value).toContain("![a](/api/v1/attachments/1/content)");
    expect(value).toContain("![b](/api/v1/attachments/2/content)");
    expect(value).toEndWith("antes depois");
  });

  test("an upload finishing after the editor was remounted lands in the newer draft, keeping what was typed since", async () => {
    const pending: Array<(snippets: string[]) => void> = [];
    function Tabs() {
      const [value, setValue] = useState("rascunho");
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen((o) => !o)}>
            alternar
          </button>
          {open && (
            <MarkdownEditor
              label="Comentário"
              value={value}
              onChange={setValue}
              onPasteFiles={() =>
                new Promise<string[]>((resolve) => pending.push(resolve))
              }
              searchPeople={async () => []}
            />
          )}
          <output data-testid="draft">{value}</output>
        </>
      );
    }
    render(<Tabs />);
    const first = screen.getByRole("textbox", { name: "Comentário" });
    await act(async () => {
      paste(first, [new File(["a"], "a.png", { type: "image/png" })]);
    });
    fireEvent.click(screen.getByRole("button", { name: "alternar" }));
    fireEvent.click(screen.getByRole("button", { name: "alternar" }));
    const draft = screen.getByTestId("draft").textContent ?? "";
    fireEvent.change(screen.getByRole("textbox", { name: "Comentário" }), {
      target: { value: `${draft} editado depois` },
    });
    await act(async () => {
      pending[0]?.(["![a](/api/v1/attachments/1/content)"]);
    });
    expect(screen.getByTestId("draft").textContent).toBe(
      `${draft} editado depois`.replace(
        /!\[[^\]]*\]\(pasting:[^)]*\)/,
        "![a](/api/v1/attachments/1/content)",
      ),
    );
    expect(screen.getByTestId("draft").textContent).toContain(
      "![a](/api/v1/attachments/1/content)",
    );
  });

  test("text typed before a pending image moves its placeholder, and the markdown lands where the image was pasted", async () => {
    const pending: Array<(snippets: string[]) => void> = [];
    render(
      <Harness
        onPasteFiles={() =>
          new Promise<string[]>((resolve) => pending.push(resolve))
        }
      />,
    );
    const textarea = screen.getByRole("textbox", {
      name: "Descrição",
    }) as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(6, 6);
    await act(async () => {
      paste(textarea, [new File(["a"], "a.png", { type: "image/png" })]);
    });
    const withToken = screen.getByTestId("value").textContent ?? "";
    expect(withToken).not.toBe("antes depois");
    expect(withToken).toStartWith("antes ");
    expect(withToken).toEndWith("depois");
    fireEvent.change(textarea, { target: { value: `Olá, ${withToken}` } });
    await act(async () => {
      pending[0]?.(["![a](/api/v1/attachments/1/content)"]);
    });
    expect(screen.getByTestId("value").textContent).toBe(
      "Olá, antes ![a](/api/v1/attachments/1/content)depois",
    );
  });

  test("two pending pastes at different places each land at their own place, whatever order they finish in", async () => {
    const pending: Array<(snippets: string[]) => void> = [];
    render(
      <Harness
        onPasteFiles={() =>
          new Promise<string[]>((resolve) => pending.push(resolve))
        }
      />,
    );
    const textarea = screen.getByRole("textbox", {
      name: "Descrição",
    }) as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(0, 0);
    await act(async () => {
      paste(textarea, [new File(["a"], "a.png", { type: "image/png" })]);
    });
    // NOTE: the second image goes in front of "depois", wherever that is now.
    const before = (screen.getByTestId("value").textContent ?? "").indexOf(
      "depois",
    );
    textarea.setSelectionRange(before, before);
    await act(async () => {
      paste(textarea, [new File(["b"], "b.png", { type: "image/png" })]);
    });
    // NOTE: the first one finishing first must not shift the second into the middle of its markdown.
    await act(async () => {
      pending[0]?.(["![a](/api/v1/attachments/1/content)"]);
    });
    await act(async () => {
      pending[1]?.(["![b](/api/v1/attachments/2/content)"]);
    });
    expect(screen.getByTestId("value").textContent).toBe(
      "![a](/api/v1/attachments/1/content)antes ![b](/api/v1/attachments/2/content)depois",
    );
  });

  test("an upload that gives nothing back leaves no placeholder behind", async () => {
    const pending: Array<(snippets: string[]) => void> = [];
    render(
      <Harness
        onPasteFiles={() =>
          new Promise<string[]>((resolve) => pending.push(resolve))
        }
      />,
    );
    const textarea = screen.getByRole("textbox", {
      name: "Descrição",
    }) as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(6, 6);
    await act(async () => {
      paste(textarea, [new File(["a"], "a.png", { type: "image/png" })]);
    });
    await act(async () => {
      pending[0]?.([]);
    });
    expect(screen.getByTestId("value").textContent).toBe("antes depois");
  });

  test("when two images settle together, a selection between them stays on the same text", async () => {
    const pending: Array<(snippets: string[]) => void> = [];
    render(
      <Harness
        onPasteFiles={() =>
          new Promise<string[]>((resolve) => pending.push(resolve))
        }
      />,
    );
    const textarea = screen.getByRole("textbox", {
      name: "Descrição",
    }) as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(0, 0);
    await act(async () => {
      paste(textarea, [new File(["a"], "a.png", { type: "image/png" })]);
    });
    const end = (screen.getByTestId("value").textContent ?? "").length;
    textarea.setSelectionRange(end, end);
    await act(async () => {
      paste(textarea, [new File(["b"], "b.png", { type: "image/png" })]);
    });
    // NOTE: "antes" selected, between the two pending images.
    const text = screen.getByTestId("value").textContent ?? "";
    const start = text.indexOf("antes");
    textarea.setSelectionRange(start, start + "antes".length);
    await act(async () => {
      pending[0]?.(["![a](/api/v1/attachments/1/content)"]);
      pending[1]?.(["![b](/api/v1/attachments/2/content)"]);
    });
    expect(textarea.value).toBe(
      "![a](/api/v1/attachments/1/content)antes depois![b](/api/v1/attachments/2/content)",
    );
    expect(
      textarea.value.slice(textarea.selectionStart, textarea.selectionEnd),
    ).toBe("antes");
  });
});

function drag(type: "dragover" | "drop", target: HTMLElement, files: File[]) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    value: {
      files,
      items: files.map((file) => ({ kind: "file", type: file.type })),
      types: ["Files"],
      dropEffect: "none",
    },
  });
  target.dispatchEvent(event);
  return event;
}

describe("any file pasted into or dropped on the editor", () => {
  const pdfLink = "[nota.pdf](/api/v1/attachments/9/content)";
  const imageMarkdown = "![tela.png](/api/v1/attachments/5/content)";
  const answer = async (files: File[]) =>
    files.map((file) =>
      file.type.startsWith("image/") ? imageMarkdown : pdfLink,
    );

  function mountAtCaret(received: File[][]) {
    render(
      <Harness
        onPasteFiles={async (files) => {
          received.push(files);
          return answer(files);
        }}
      />,
    );
    const textarea = screen.getByRole("textbox", {
      name: "Descrição",
    }) as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(6, 6);
    return textarea;
  }

  for (const how of ["paste", "drop"] as const) {
    test(`a ${how === "drop" ? "dropped" : "pasted"} PDF goes to the caller and its link lands at the caret`, async () => {
      const received: File[][] = [];
      const textarea = mountAtCaret(received);
      const pdf = new File(["%PDF"], "nota.pdf", { type: "application/pdf" });
      if (how === "drop") {
        expect(drag("dragover", textarea, [pdf]).defaultPrevented).toBe(true);
      }
      let event: Event | undefined;
      await act(async () => {
        event =
          how === "paste"
            ? paste(textarea, [pdf])
            : drag("drop", textarea, [pdf]);
      });
      expect(event?.defaultPrevented).toBe(true);
      await waitFor(() =>
        expect(screen.getByTestId("value").textContent).toBe(
          `antes ${pdfLink}depois`,
        ),
      );
      expect(received).toEqual([[pdf]]);
    });

    test(`a ${how === "drop" ? "dropped" : "pasted"} image is still embedded`, async () => {
      const received: File[][] = [];
      const textarea = mountAtCaret(received);
      const image = new File(["x"], "tela.png", { type: "image/png" });
      await act(async () => {
        if (how === "paste") paste(textarea, [image]);
        else drag("drop", textarea, [image]);
      });
      await waitFor(() =>
        expect(screen.getByTestId("value").textContent).toBe(
          `antes ${imageMarkdown}depois`,
        ),
      );
      expect(received).toEqual([[image]]);
    });
  }

  test("a mixed drop takes every file, each one's markdown in the drop's order", async () => {
    const received: File[][] = [];
    const textarea = mountAtCaret(received);
    const image = new File(["x"], "tela.png", { type: "image/png" });
    const pdf = new File(["%PDF"], "nota.pdf", { type: "application/pdf" });
    await act(async () => {
      drag("drop", textarea, [image, pdf]);
    });
    await waitFor(() =>
      expect(screen.getByTestId("value").textContent).toBe(
        `antes ${imageMarkdown}\n${pdfLink}depois`,
      ),
    );
    expect(received).toEqual([[image, pdf]]);
  });

  test("dragged text, and any drop without the handler, is left to the browser", async () => {
    const received: File[][] = [];
    const textarea = mountAtCaret(received);
    const text = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(text, "dataTransfer", {
      value: { files: [], items: [], types: ["text/plain"] },
    });
    textarea.dispatchEvent(text);
    expect(text.defaultPrevented).toBe(false);
    expect(drag("drop", textarea, []).defaultPrevented).toBe(false);
    expect(received).toEqual([]);
    cleanup();
    render(<Harness />);
    const bare = screen.getByRole("textbox", { name: "Descrição" });
    const pdf = new File(["%PDF"], "nota.pdf", { type: "application/pdf" });
    expect(drag("dragover", bare, [pdf]).defaultPrevented).toBe(false);
    expect(drag("drop", bare, [pdf]).defaultPrevented).toBe(false);
  });
});

// NOTE: Excel, Word, Google Sheets and a browser selection put `text/html` and `text/plain` on the
// clipboard, and some add a PNG render of what was copied; that paste is text. A file copied in Finder
// carries no html, at most its name as `text/plain`; Chrome's "Copy image" carries html (an `<img>`)
// and no plain text. Both are files.
describe("a paste that carries html and plain text is text", () => {
  for (const [what, files, text, taken] of [
    [
      "a PNG beside text/html and text/plain (cells from Excel)",
      [new File(["x"], "image.png", { type: "image/png" })],
      {
        "text/plain": "a\tb",
        "text/html": "<table><tr><td>a</td></tr></table>",
      },
      false,
    ],
    [
      "a PNG beside text/html with no plain text (Chrome's Copy image)",
      [new File(["x"], "image.png", { type: "image/png" })],
      { "text/html": '<img src="https://example.com/x.png">' },
      true,
    ],
    [
      "a PNG beside text/html and an empty text/plain",
      [new File(["x"], "image.png", { type: "image/png" })],
      {
        "text/plain": "",
        "text/html": '<img src="https://example.com/x.png">',
      },
      true,
    ],
    [
      "a PDF with no html (Finder)",
      [new File(["%PDF"], "nota.pdf", { type: "application/pdf" })],
      {},
      true,
    ],
    [
      "a PNG with text/plain only (Finder, the name as text)",
      [new File(["x"], "tela.png", { type: "image/png" })],
      { "text/plain": "tela.png" },
      true,
    ],
  ] as const) {
    test(`${what}: ${taken ? "becomes an attachment" : "is left to the browser"}`, async () => {
      const received: File[][] = [];
      render(
        <Harness
          onPasteFiles={async (got) => {
            received.push(got);
            return ["[arquivo](/api/v1/attachments/9/content)"];
          }}
        />,
      );
      const textarea = screen.getByRole("textbox", { name: "Descrição" });
      let event: Event | undefined;
      await act(async () => {
        event = paste(textarea, [...files], text);
      });
      expect(event?.defaultPrevented).toBe(taken);
      if (taken) {
        expect(received).toEqual([[...files]]);
        await waitFor(() =>
          expect(screen.getByTestId("value").textContent).toContain(
            "[arquivo](/api/v1/attachments/9/content)",
          ),
        );
      } else {
        expect(received).toEqual([]);
        expect(screen.getByTestId("value").textContent).toBe("antes depois");
      }
    });
  }
});
