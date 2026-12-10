/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useState } from "react";
import { MarkdownEditor } from "@/client/components/MarkdownEditor";
import { MarkdownView } from "@/client/components/MarkdownView";
import { serializeTable, tableFromClipboard } from "@/client/lib/markdownTable";

// NOTE: fazer-ai/projects#523. A block pasted from a spreadsheet goes into the description or the
// comment as a GFM table. The parsing itself is covered in tests/client/lib/markdownTable.test.ts;
// these are the editor's decisions around it.

function Harness({
  initial = "antes depois",
  maxLength,
  onPasteFiles,
}: {
  initial?: string;
  maxLength?: number;
  onPasteFiles?: (files: File[]) => Promise<string[]>;
}) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <MarkdownEditor
        label="Descrição"
        value={value}
        onChange={setValue}
        maxLength={maxLength}
        onPasteFiles={onPasteFiles}
        searchPeople={async () => []}
      />
      <output data-testid="value">{value}</output>
    </>
  );
}

const SHEET = "Etapa\tCusto\nCopy\tR$ 1.200,00\nDev\tR$ 4.500,00";
const TABLE = [
  "| Etapa |       Custo |",
  "| ----- | ----------: |",
  "| Copy  | R$ 1.200,00 |",
  "| Dev   | R$ 4.500,00 |",
].join("\n");

function paste(
  target: HTMLElement,
  data: Record<string, string>,
  files: File[] = [],
) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      files,
      getData: (type: string) => data[type] ?? "",
      types: [...Object.keys(data), ...(files.length ? ["Files"] : [])],
    },
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

const field = () =>
  screen.getByRole("textbox", { name: "Descrição" }) as HTMLTextAreaElement;
const value = () => screen.getByTestId("value").textContent;

describe("pasting a spreadsheet block into the markdown editor", () => {
  afterEach(() => cleanup());

  test("goes in at the caret as a table block, and says what it did", () => {
    render(<Harness />);
    field().focus();
    field().setSelectionRange(6, 6);
    const event = paste(field(), { "text/plain": SHEET });
    expect(event.defaultPrevented).toBe(true);
    expect(value()).toBe(`antes \n\n${TABLE}\n\ndepois`);
    expect(screen.getAllByText(/3 rows and 2 columns/)).not.toHaveLength(0);
  });

  test("replaces the selection", () => {
    render(<Harness initial={"um\n\nTROCAR\n\ndois"} />);
    field().setSelectionRange(4, 10);
    paste(field(), { "text/plain": SHEET });
    expect(value()).toBe(`um\n\n${TABLE}\n\ndois`);
  });

  test("Ctrl/Cmd+Shift+V pastes the text as it came", () => {
    render(<Harness />);
    fireEvent.keyDown(field(), { key: "V", shiftKey: true, ctrlKey: true });
    const plain = paste(field(), { "text/plain": SHEET });
    expect(plain.defaultPrevented).toBe(false);
    fireEvent.keyDown(field(), { key: "v", metaKey: true });
    expect(paste(field(), { "text/plain": SHEET }).defaultPrevented).toBe(true);
  });

  test("one cell, or text with no tab, is the browser's paste", () => {
    render(<Harness />);
    expect(
      paste(field(), { "text/plain": "só uma célula" }).defaultPrevented,
    ).toBe(false);
    expect(value()).toBe("antes depois");
  });

  test("Excel's picture of the cells never becomes an attachment", () => {
    const received: File[][] = [];
    render(
      <Harness
        onPasteFiles={async (files) => {
          received.push(files);
          return [];
        }}
      />,
    );
    field().setSelectionRange(12, 12);
    paste(
      field(),
      {
        "text/html":
          "<table><tr><td>Etapa</td><td>Custo</td></tr><tr><td>Copy</td><td>R$ 1.200,00</td></tr><tr><td>Dev</td><td>R$ 4.500,00</td></tr></table>",
        "text/plain": SHEET,
      },
      [new File(["png"], "image.png", { type: "image/png" })],
    );
    expect(received).toEqual([]);
    expect(value()).toBe(`antes depois\n\n${TABLE}`);
  });

  test("a table past the limit pastes nothing and says why, and typing clears the message", () => {
    render(<Harness maxLength={40} />);
    const event = paste(field(), { "text/plain": SHEET });
    expect(event.defaultPrevented).toBe(true);
    expect(value()).toBe("antes depois");
    expect(screen.getAllByText(/limit of 40 characters/)).not.toHaveLength(0);
    fireEvent.change(field(), { target: { value: "antes depois!" } });
    expect(screen.queryAllByText(/limit of 40 characters/)).toHaveLength(0);
  });

  test("a bare address in a cell links to itself in the preview, with no backslash added", () => {
    const model = tableFromClipboard({
      html: "",
      plain:
        "Arquivo\tDono\nhttps://example.com/my_file?a=1&b=2\tana_lima@example.com",
    });
    const { container } = render(
      <MarkdownView markdown={model ? serializeTable(model) : ""} />,
    );
    const links = [...container.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "https://example.com/my_file?a=1&b=2",
      "mailto:ana_lima@example.com",
    ]);
    expect(links.map((a) => a.textContent)).toEqual([
      "https://example.com/my_file?a=1&b=2",
      "ana_lima@example.com",
    ]);
  });

  test("an address inside parentheses or with a pipe still links where it pointed", () => {
    const model = tableFromClipboard({
      html: "",
      plain:
        "Nota\tLink\nver (https://example.com/my_file).\thttps://example.com/a|b",
    });
    const { container } = render(
      <MarkdownView markdown={model ? serializeTable(model) : ""} />,
    );
    expect(
      [...container.querySelectorAll("a")].map((a) => a.getAttribute("href")),
    ).toEqual(["https://example.com/my_file", "https://example.com/a%7Cb"]);
    expect(container.querySelector("td")?.textContent).toBe(
      "ver (https://example.com/my_file).",
    );
  });

  test("an address after a colon, or an e-mail inside parentheses, links as typed", () => {
    const model = tableFromClipboard({
      html: "",
      plain:
        "Nota\tDono\nURL:https://example.com/my_file\t(ana_lima@example.com)",
    });
    const { container } = render(
      <MarkdownView markdown={model ? serializeTable(model) : ""} />,
    );
    expect(
      [...container.querySelectorAll("a")].map((a) => a.getAttribute("href")),
    ).toEqual(["https://example.com/my_file", "mailto:ana_lima@example.com"]);
  });

  test("an address in angle brackets, an entity after one and e-mails with edge underscores read as typed", () => {
    const model = tableFromClipboard({
      html: "",
      plain: [
        "Link\tDono",
        "<https://example.com/my_file>\tfirst__last@example.com",
        "https://x.com/&copy;\t_support@example.com team_@example.com",
      ].join("\n"),
    });
    const { container } = render(
      <MarkdownView markdown={model ? serializeTable(model) : ""} />,
    );
    expect(
      [...container.querySelectorAll("a")].map((a) => a.getAttribute("href")),
    ).toEqual([
      "https://example.com/my_file",
      "mailto:first__last@example.com",
      "https://x.com/",
      "mailto:_support@example.com",
      "mailto:team_@example.com",
    ]);
    // NOTE: an entity glued to an address reads as it reads anywhere in the preview: no escape
    // keeps it literal there, since a backslash would be taken into the address.
    expect(container.querySelectorAll("td")[2]?.textContent).toBe(
      "https://x.com/©",
    );
  });

  test("what follows an address where its link ends reads as typed, never as formatting", () => {
    const model = tableFromClipboard({
      html: "",
      plain: "Link\tx\nhttps://example.com/*.*\ty",
    });
    const { container } = render(
      <MarkdownView markdown={model ? serializeTable(model) : ""} />,
    );
    expect(container.querySelector("a")?.getAttribute("href")).toBe(
      "https://example.com/",
    );
    expect(container.querySelector("em")).toBeNull();
    expect(container.querySelectorAll("td")[0]?.textContent).toBe(
      "https://example.com/*.*",
    );
  });

  test("a markdown link whose text is an address reads as typed, both addresses linked as they are", () => {
    const model = tableFromClipboard({
      html: "",
      plain: "Link\tx\n[https://x.com/a_b](https://y.com/c_d)\ty",
    });
    const { container } = render(
      <MarkdownView markdown={model ? serializeTable(model) : ""} />,
    );
    expect(
      [...container.querySelectorAll("a")].map((a) => a.getAttribute("href")),
    ).toEqual(["https://x.com/a_b", "https://y.com/c_d"]);
    expect(container.querySelectorAll("td")[0]?.textContent).toBe(
      "[https://x.com/a_b](https://y.com/c_d)",
    );
  });

  test("a cell that would start a list on its own is read as the cell it is", () => {
    const model = tableFromClipboard({
      html: "",
      plain: "Link\tx\n- https://example.com/my_file<id>\ty",
    });
    const { container } = render(
      <MarkdownView markdown={model ? serializeTable(model) : ""} />,
    );
    expect(container.querySelector("a")?.getAttribute("href")).toBe(
      "https://example.com/my_file",
    );
    expect(container.querySelectorAll("td")[0]?.textContent).toBe(
      "- https://example.com/my_file<id>",
    );
  });

  test("a field with no limit still refuses a table past what the editor holds", () => {
    render(<Harness />);
    const long = "x".repeat(6_000);
    paste(field(), {
      "text/plain": Array.from({ length: 40 }, () => `${long}\t${long}`).join(
        "\n",
      ),
    });
    expect(value()).toBe("antes depois");
    expect(screen.getAllByText(/limit of/)).not.toHaveLength(0);
  });

  test("a table that fills an empty field to its limit goes in, since no blank line is added around it", () => {
    render(<Harness initial="" maxLength={23} />);
    paste(field(), { "text/plain": "a\tb" });
    expect(value()).toBe("| a | b |\n| --- | --- |");
  });
});
