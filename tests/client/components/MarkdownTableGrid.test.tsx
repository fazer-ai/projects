/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useEffect, useState } from "react";
import { MarkdownEditor } from "@/client/components/MarkdownEditor";
import { useModalController } from "@/client/components/Modal";
import {
  emptyTable,
  TableGridDialog,
  type TableGridPayload,
} from "@/client/components/TableGrid";
import type { TableModel } from "@/client/lib/markdownTable";

// NOTE: fazer-ai/projects#524. The editor's Table button: a size picker and a grid that writes a new
// table at the caret, and, with the caret in a table, the same grid over that table, written back in
// its place. Finding the table is covered in tests/client/lib/markdownTable.test.ts.

const DOC = [
  "Fornecedores:",
  "",
  "| Fornecedor | Valor |",
  "| ---------- | ----: |",
  "| Norte      |   2.400 |",
  "",
  "Fim.",
].join("\n");

// NOTE: stands in for an upload that settles while the grid is open and changes the text before
// the table.
function ShiftingHarness({
  shift,
  initial = DOC,
  maxLength,
}: {
  shift: (text: string) => string;
  initial?: string;
  maxLength?: number;
}) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <MarkdownEditor
        label="Descrição"
        value={value}
        onChange={setValue}
        maxLength={maxLength}
        searchPeople={async () => []}
      />
      <button type="button" onClick={() => setValue(shift)}>
        shift
      </button>
      <output data-testid="value">{value}</output>
    </>
  );
}

function Harness({
  initial = DOC,
  maxLength,
}: {
  initial?: string;
  maxLength?: number;
}) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <MarkdownEditor
        label="Descrição"
        value={value}
        onChange={setValue}
        maxLength={maxLength}
        searchPeople={async () => []}
      />
      <output data-testid="value">{value}</output>
    </>
  );
}

const field = () =>
  screen.getByRole("textbox", { name: "Descrição" }) as HTMLTextAreaElement;
const value = () => screen.getByTestId("value").textContent ?? "";

function caretAt(position: number) {
  const el = field();
  el.focus();
  el.setSelectionRange(position, position);
  // NOTE: React holds back onSelect while it believes a mouse button is down, and a mousedown with
  // no mouseup in an earlier file of the same process leaves it believing that (#527's CI).
  fireEvent.mouseUp(el);
  fireEvent.select(el);
}

async function openDialog() {
  const dialog = await screen.findByRole("dialog", {
    name: /New table|Edit table/,
  });
  return within(dialog);
}

function cell(dialog: ReturnType<typeof within>, name: string) {
  return dialog.getByRole("textbox", { name }) as HTMLTextAreaElement;
}

describe("the Table button of the markdown editor", () => {
  afterEach(() => cleanup());

  test("reads Edit table with the caret in a table, and Table elsewhere", async () => {
    render(<Harness />);
    caretAt(DOC.indexOf("Norte"));
    expect(
      await screen.findByRole("button", { name: /Edit table/ }),
    ).toBeTruthy();
    caretAt(DOC.length);
    expect(await screen.findByRole("button", { name: /^Table$/ })).toBeTruthy();
  });

  test("a line of pipes that is not a table, as in a code block, leaves the button as Table", async () => {
    const code = "```\na | b\n--- | ---\n```\n\n| x | y |\n| - | - |";
    render(<Harness initial={code} />);
    caretAt(code.indexOf("| x"));
    expect(
      await screen.findByRole("button", { name: /Edit table/ }),
    ).toBeTruthy();
    caretAt(code.indexOf("a | b") + 1);
    expect(await screen.findByRole("button", { name: /^Table$/ })).toBeTruthy();
  });

  test("a picked size opens an empty grid of that size, and Insert writes it as a block at the caret", async () => {
    render(<Harness initial="antes depois" />);
    caretAt(6);
    fireEvent.click(screen.getByRole("button", { name: /^Table$/ }));
    fireEvent.click(
      await screen.findByRole("button", { name: "2 rows × 3 columns" }),
    );
    const dialog = await openDialog();
    expect(dialog.getAllByRole("textbox")).toHaveLength(6);
    fireEvent.change(cell(dialog, "Header, column 1"), {
      target: { value: "Item" },
    });
    fireEvent.change(cell(dialog, "Row 1, column 3"), {
      target: { value: "a|b" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Insert table" }));
    await waitFor(() =>
      expect(value()).toBe(
        [
          "antes ",
          "",
          "| Item |     |      |",
          "| ---- | --- | ---- |",
          "|      |     | a\\|b |",
          "",
          "depois",
        ].join("\n"),
      ),
    );
    expect(screen.getAllByText("Table inserted.")).not.toHaveLength(0);
  });

  test("with the caret in a table, the grid opens over it and Update replaces only the table", async () => {
    render(<Harness />);
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    expect(cell(dialog, "Row 1, column 1").value).toBe("Norte");
    expect(
      dialog.getByRole("button", { name: "Align right", pressed: true }),
    ).toBeTruthy();
    fireEvent.change(cell(dialog, "Row 1, column 1"), {
      target: { value: "Studio Norte" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Update table" }));
    await waitFor(() =>
      expect(value()).toBe(
        [
          "Fornecedores:",
          "",
          "| Fornecedor   | Valor |",
          "| ------------ | ----: |",
          "| Studio Norte | 2.400 |",
          "",
          "Fim.",
        ].join("\n"),
      ),
    );
  });

  // NOTE: a browser's insertText types into whatever holds the focus. With the dialog's focus trap
  // still up, that was the grid's cell, and Update closed the dialog with the text as it was.
  function browserInsertText(typedInto: string[]) {
    const original = document.execCommand;
    document.execCommand = ((command: string, _ui?: boolean, text?: string) => {
      const target = document.activeElement;
      if (
        command !== "insertText" ||
        !(
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement
        )
      )
        return false;
      typedInto.push(target.tagName);
      const from = target.selectionStart ?? 0;
      const next =
        target.value.slice(0, from) +
        (text ?? "") +
        target.value.slice(target.selectionEnd ?? from);
      // NOTE: the prototype's setter, as the browser's own edit does, so React sees the change.
      Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(target),
        "value",
      )?.set?.call(target, next);
      target.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }) as typeof document.execCommand;
    return () => {
      document.execCommand = original;
    };
  }

  async function updateFirstSupplier(
    beforeUpdate?: (textarea: HTMLTextAreaElement) => void,
  ) {
    render(<Harness />);
    caretAt(DOC.indexOf("Norte"));
    const textarea = field();
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    const edited = cell(dialog, "Row 1, column 1");
    fireEvent.change(edited, { target: { value: "Studio Norte" } });
    edited.focus();
    beforeUpdate?.(textarea);
    fireEvent.click(dialog.getByRole("button", { name: "Update table" }));
  }

  test("Update goes in through the editing command once the field has the focus back, so one undo takes it out", async () => {
    const typedInto: string[] = [];
    const restore = browserInsertText(typedInto);
    try {
      await updateFirstSupplier();
      await waitFor(() =>
        expect(value()).toContain("| Studio Norte | 2.400 |"),
      );
      expect(typedInto).toEqual(["TEXTAREA"]);
      expect(await screen.findAllByText("Table updated.")).not.toHaveLength(0);
    } finally {
      restore();
    }
  });

  test("a field that never gets the focus back still gets the table, and the command never types into the field that has it", async () => {
    const typedInto: string[] = [];
    const restore = browserInsertText(typedInto);
    try {
      const elsewhere = document.createElement("input");
      document.body.append(elsewhere);
      await updateFirstSupplier((textarea) => {
        textarea.focus = () => elsewhere.focus();
      });
      await waitFor(
        () => expect(value()).toContain("| Studio Norte | 2.400 |"),
        { timeout: 5_000 },
      );
      expect(typedInto).toEqual([]);
      expect(elsewhere.value).toBe("");
      elsewhere.remove();
    } finally {
      restore();
    }
  });

  test("text that moved while the grid was open still has the table replaced where it now is", async () => {
    render(<ShiftingHarness shift={(text) => `Upload pronto.\n\n${text}`} />);
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    fireEvent.change(cell(dialog, "Row 1, column 1"), {
      target: { value: "Studio Norte" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "shift", hidden: true }),
    );
    fireEvent.click(dialog.getByRole("button", { name: "Update table" }));
    await waitFor(() =>
      expect(value()).toBe(
        [
          "Upload pronto.",
          "",
          "Fornecedores:",
          "",
          "| Fornecedor   | Valor |",
          "| ------------ | ----: |",
          "| Studio Norte | 2.400 |",
          "",
          "Fim.",
        ].join("\n"),
      ),
    );
  });

  test("a table that is no longer in the text as it was is not updated, and the grid says so", async () => {
    render(
      <ShiftingHarness shift={(text) => text.replace("Norte ", "Sul   ")} />,
    );
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    fireEvent.click(
      screen.getByRole("button", { name: "shift", hidden: true }),
    );
    fireEvent.click(dialog.getByRole("button", { name: "Update table" }));
    expect(dialog.getByRole("alert").textContent).toContain(
      "changed in the text",
    );
    expect(value()).toContain("| Sul   ");
  });

  test("a table that now appears twice is not updated, since which one was opened is not known", async () => {
    const table = DOC.split("\n\n")[1] ?? "";
    render(<ShiftingHarness shift={(text) => `${table}\n\n${text}`} />);
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    fireEvent.click(
      screen.getByRole("button", { name: "shift", hidden: true }),
    );
    fireEvent.click(dialog.getByRole("button", { name: "Update table" }));
    expect(dialog.getByRole("alert").textContent).toContain(
      "changed in the text",
    );
    expect(value()).toBe(`${table}\n\n${DOC}`);
  });

  test("text that moves while the dialog still holds the focus has the table written where it now is", async () => {
    render(<ShiftingHarness shift={(text) => `Upload pronto.\n\n${text}`} />);
    const textarea = field();
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    fireEvent.change(cell(dialog, "Row 1, column 1"), {
      target: { value: "Studio Norte" },
    });
    textarea.focus = () => {};
    fireEvent.click(dialog.getByRole("button", { name: "Update table" }));
    fireEvent.click(
      screen.getByRole("button", { name: "shift", hidden: true }),
    );
    Reflect.deleteProperty(textarea, "focus");
    await waitFor(() =>
      expect(value()).toBe(
        [
          "Upload pronto.",
          "",
          "Fornecedores:",
          "",
          "| Fornecedor   | Valor |",
          "| ------------ | ----: |",
          "| Studio Norte | 2.400 |",
          "",
          "Fim.",
        ].join("\n"),
      ),
    );
  });

  test("a new table goes where the caret was when the picker opened, even if the text changed while the grid was open", async () => {
    render(
      <ShiftingHarness
        initial="antes depois"
        shift={(text) => `Upload pronto. ${text}`}
      />,
    );
    const textarea = field();
    caretAt(6);
    fireEvent.click(screen.getByRole("button", { name: /^Table$/ }));
    fireEvent.click(
      await screen.findByRole("button", { name: "1 row × 2 columns" }),
    );
    const dialog = await openDialog();
    fireEvent.click(
      screen.getByRole("button", { name: "shift", hidden: true }),
    );
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    fireEvent.click(dialog.getByRole("button", { name: "Insert table" }));
    await waitFor(() =>
      expect(value()).toBe(
        "Upload pronto. antes \n\n|     |     |\n| --- | --- |\n\ndepois",
      ),
    );
  });

  test("a table refused after the dialog closed opens the grid again on the draft", async () => {
    const LONG_NAME = "Studio Norte Comunicação e Design Ltda";
    render(
      <ShiftingHarness
        maxLength={DOC.length + 100}
        shift={(text) => `${"x".repeat(88)}\n\n${text}`}
      />,
    );
    const textarea = field();
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    fireEvent.change(cell(dialog, "Row 1, column 1"), {
      target: { value: LONG_NAME },
    });
    textarea.focus = () => {};
    fireEvent.click(dialog.getByRole("button", { name: "Update table" }));
    fireEvent.click(
      screen.getByRole("button", { name: "shift", hidden: true }),
    );
    Reflect.deleteProperty(textarea, "focus");
    const reopened = await screen.findByRole("dialog", { name: /Edit table/ });
    expect(
      (
        within(reopened).getByRole("textbox", {
          name: "Row 1, column 1",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe(LONG_NAME);
    expect(value()).toContain("| Norte      |");
    expect(within(reopened).getByRole("alert").textContent).toContain(
      "limit of",
    );
    fireEvent.click(within(reopened).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Discard changes?")).toBeTruthy();
  });

  test("a second click on Insert while the dialog closes writes the table once", async () => {
    const written: TableModel[] = [];
    // NOTE: a close that leaves the dialog on screen, as Radix does for its exit animation.
    function Lingering() {
      const modal = useModalController<TableGridPayload>();
      useEffect(() => {
        modal.open({ model: emptyTable(1, 2), editing: false });
      }, [modal.open]);
      return (
        <TableGridDialog
          modal={{ ...modal, close: () => {} }}
          onConfirm={(table) => {
            written.push(table);
            return null;
          }}
        />
      );
    }
    render(<Lingering />);
    const dialog = await openDialog();
    const insert = dialog.getByRole("button", { name: "Insert table" });
    fireEvent.click(insert);
    fireEvent.click(insert);
    expect(written).toHaveLength(1);
  });

  test("a block with blank cells at its edge clears the cells it lands on", async () => {
    render(<Harness />);
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        getData: (type: string) => (type === "text/plain" ? "x\t\nz\t" : ""),
      },
    });
    act(() => {
      cell(dialog, "Row 1, column 1").dispatchEvent(event);
    });
    expect(cell(dialog, "Row 1, column 1").value).toBe("x");
    expect(cell(dialog, "Row 1, column 2").value).toBe("");
    expect(cell(dialog, "Row 2, column 1").value).toBe("z");
  });

  test("an Enter that picks an IME candidate neither moves nor adds a row", async () => {
    render(<Harness />);
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    const last = cell(dialog, "Row 1, column 1");
    last.focus();
    fireEvent.keyDown(last, { key: "Enter", isComposing: true });
    expect(dialog.getAllByRole("textbox")).toHaveLength(4);
    expect(document.activeElement).toBe(last);
  });

  test("a table with more cells than the grid holds is not opened in it, and the editor says so", async () => {
    const big = [
      "| a | b |",
      "| - | - |",
      ...Array.from({ length: 1_000 }, (_, i) => `| ${i} | x |`),
    ].join("\n");
    render(<Harness initial={big} />);
    caretAt(2);
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    expect(
      (await screen.findAllByText(/more than 2000 cells/)).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("a grid at its size adds no row or column, and says so", async () => {
    const full = [
      "| a | b |",
      "| - | - |",
      ...Array.from({ length: 999 }, (_, i) => `| ${i} | x |`),
    ].join("\n");
    render(<Harness initial={full} />);
    caretAt(2);
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    fireEvent.click(dialog.getByRole("button", { name: "Row" }));
    expect(dialog.getByRole("alert").textContent).toContain(
      "at most 2000 cells",
    );
    fireEvent.click(dialog.getByRole("button", { name: "Column" }));
    expect(dialog.getAllByRole("textbox")).toHaveLength(2_000);
  });

  test("a one-column table's rows have no pipe, and the caret in them still reads Edit table", async () => {
    const text = "Header\n:---\nbody";
    render(<Harness initial={text} />);
    caretAt(text.indexOf("body") + 1);
    expect(
      await screen.findByRole("button", { name: /Edit table/ }),
    ).toBeTruthy();
  });

  test("a grid opened from the picker gives the focus back to the Table button when it closes", async () => {
    render(<Harness initial="" />);
    caretAt(0);
    const button = screen.getByRole("button", { name: /^Table$/ });
    fireEvent.click(button);
    fireEvent.click(
      await screen.findByRole("button", { name: "2 rows × 2 columns" }),
    );
    const dialog = await openDialog();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  test("a column is as wide as its longest cell up to a cap, and a longer cell wraps onto more lines", async () => {
    render(<Harness />);
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    const widthOf = (name: string) => cell(dialog, name).style.minWidth;
    expect(widthOf("Row 1, column 1")).toBe("calc(10ch + 1rem)");
    expect(widthOf("Header, column 1")).toBe(widthOf("Row 1, column 1"));
    fireEvent.change(cell(dialog, "Row 1, column 1"), {
      target: { value: "Studio Norte Comunicação e Design Ltda, filial Sul" },
    });
    expect(widthOf("Header, column 1")).toBe("calc(32ch + 1rem)");
    expect(Number(cell(dialog, "Row 1, column 1").rows)).toBe(2);
    expect(Number(cell(dialog, "Header, column 1").rows)).toBe(1);
    expect(widthOf("Row 1, column 2")).toBe("calc(8ch + 1rem)");
    fireEvent.change(cell(dialog, "Row 1, column 2"), {
      target: { value: "1\n2" },
    });
    expect(cell(dialog, "Row 1, column 2").value).toBe("1 2");
  });

  test("Tab on the last cell adds a row, and Enter goes down", async () => {
    render(<Harness />);
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    fireEvent.keyDown(cell(dialog, "Row 1, column 2"), { key: "Tab" });
    await waitFor(() =>
      expect(document.activeElement).toBe(cell(dialog, "Row 2, column 1")),
    );
    fireEvent.keyDown(cell(dialog, "Header, column 2"), { key: "Enter" });
    expect(document.activeElement).toBe(cell(dialog, "Row 1, column 2"));
  });

  test("the last column and the header row cannot be removed, alignment toggles", async () => {
    render(<Harness initial="" />);
    caretAt(0);
    fireEvent.click(screen.getByRole("button", { name: /^Table$/ }));
    fireEvent.click(
      await screen.findByRole("button", { name: "2 rows × 2 columns" }),
    );
    const dialog = await openDialog();
    expect(dialog.queryByRole("button", { name: "Remove row 0" })).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Remove column 2" }));
    expect(
      (
        dialog.getByRole("button", {
          name: "Remove column 1",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(dialog.getByRole("button", { name: "Center" }));
    fireEvent.click(dialog.getByRole("button", { name: "Insert table" }));
    await waitFor(() => expect(value().split("\n")[1]).toBe("| :-: |"));
  });

  test("clicking the alignment a column already has takes it off", async () => {
    render(<Harness />);
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    fireEvent.click(
      dialog.getByRole("button", { name: "Align right", pressed: true }),
    );
    expect(
      dialog.queryByRole("button", { name: "Align right", pressed: true }),
    ).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Update table" }));
    await waitFor(() => expect(value()).toContain("| ---------- | ----- |"));
  });

  test("a spreadsheet block pasted into a cell fills from it, and a line break becomes a space", async () => {
    render(<Harness />);
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    const paste = (target: HTMLElement, plain: string) => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          getData: (type: string) => (type === "text/plain" ? plain : ""),
        },
      });
      act(() => {
        target.dispatchEvent(event);
      });
      return event;
    };
    paste(cell(dialog, "Row 1, column 2"), "1\tx\n2\ty");
    expect(cell(dialog, "Row 2, column 3").value).toBe("y");
    expect(cell(dialog, "Header, column 3").value).toBe("");
    const target = cell(dialog, "Row 1, column 1");
    target.setSelectionRange(0, target.value.length);
    paste(target, "linha um\nlinha dois");
    expect(cell(dialog, "Row 1, column 1").value).toBe("linha um linha dois");
    const other = cell(dialog, "Row 1, column 2");
    other.setSelectionRange(0, other.value.length);
    paste(other, "North\rSouth");
    expect(cell(dialog, "Row 1, column 2").value).toBe("North South");
    const header = cell(dialog, "Header, column 1");
    header.setSelectionRange(0, 0);
    paste(header, "Nome\n");
    expect(cell(dialog, "Header, column 1").value).toBe("Nome Fornecedor");
    await waitFor(() => expect(header.selectionStart).toBe(5));
  });

  test("whitespace at either edge of a pasted fragment is one space where it meets the cell's text", async () => {
    render(<Harness />);
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    const target = cell(dialog, "Row 1, column 1");
    const pasteMid = (plain: string, at = 5, html = "") => {
      fireEvent.change(target, { target: { value: "helloend" } });
      target.setSelectionRange(at, at);
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          getData: (type: string) =>
            type === "text/plain" ? plain : type === "text/html" ? html : "",
        },
      });
      act(() => {
        target.dispatchEvent(event);
      });
      return cell(dialog, "Row 1, column 1").value;
    };
    expect(pasteMid(" world\nnext ")).toBe("hello world next end");
    expect(pasteMid("\tworld\nnext\t")).toBe("hello world next end");
    expect(pasteMid(" \t\n world\nnext \n\t ")).toBe("hello world next end");
    expect(pasteMid(" world\nnext")).toBe("hello world nextend");
    expect(pasteMid("world\nnext ")).toBe("helloworld next end");
    expect(pasteMid("world\nnext")).toBe("helloworld nextend");
    await waitFor(() => expect(target.selectionStart).toBe(15));
    expect(pasteMid(" a\nb ", 0)).toBe("a b helloend");
    expect(pasteMid(" a\nb ", 8)).toBe("helloend a b");
    expect(
      pasteMid(
        "a\nb",
        0,
        "<table><tr><td>a</td></tr><tr><td>b</td></tr></table>",
      ),
    ).toBe("a");
    expect(cell(dialog, "Row 2, column 1").value).toBe("b");
    fireEvent.change(cell(dialog, "Row 1, column 2"), {
      target: { value: "2.400" },
    });
    expect(pasteMid("\tvalor", 0)).toBe("");
    expect(cell(dialog, "Row 1, column 2").value).toBe("valor");
  });

  test("a table past the field's limit keeps the dialog open and says so, the text untouched", async () => {
    render(<Harness maxLength={DOC.length + 5} />);
    const long = "um nome bem mais longo que todo o resto da tabela junta";
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    fireEvent.change(cell(dialog, "Row 1, column 1"), {
      target: { value: long },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Update table" }));
    expect(dialog.getByRole("alert").textContent).toContain(
      `limit of ${DOC.length + 5} characters`,
    );
    expect(value()).toBe(DOC);
    fireEvent.change(cell(dialog, "Row 1, column 1"), {
      target: { value: "N" },
    });
    expect(dialog.queryByRole("alert")).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Update table" }));
    await waitFor(() => expect(value()).toContain("| N          |"));
  });

  test("a new table that fills an empty field to its limit goes in, since no blank line is added around it", async () => {
    render(<Harness initial="" maxLength={23} />);
    caretAt(0);
    fireEvent.click(screen.getByRole("button", { name: /^Table$/ }));
    fireEvent.click(
      await screen.findByRole("button", { name: "1 row × 2 columns" }),
    );
    const dialog = await openDialog();
    fireEvent.change(cell(dialog, "Header, column 1"), {
      target: { value: "a" },
    });
    fireEvent.change(cell(dialog, "Header, column 2"), {
      target: { value: "b" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Insert table" }));
    await waitFor(() => expect(value()).toBe("| a | b |\n| --- | --- |"));
  });

  test("a block that would grow the grid past its size is refused, the grid as it was", async () => {
    render(<Harness />);
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    const plain = Array.from({ length: 1_100 }, (_, i) => `${i}\tx`).join("\n");
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        getData: (type: string) => (type === "text/plain" ? plain : ""),
      },
    });
    act(() => {
      cell(dialog, "Row 1, column 1").dispatchEvent(event);
    });
    expect(dialog.getByRole("alert").textContent).toContain("2000 cells");
    expect(dialog.getAllByRole("textbox")).toHaveLength(4);
  });

  test("text cleared from outside, as a posted comment is, turns the button back to Table", async () => {
    render(<ShiftingHarness shift={() => ""} />);
    caretAt(DOC.indexOf("Norte"));
    await screen.findByRole("button", { name: /Edit table/ });
    fireEvent.click(screen.getByRole("button", { name: "shift" }));
    expect(await screen.findByRole("button", { name: /^Table$/ })).toBeTruthy();
  });

  test("opening a grid and leaving it untouched adds no history entry", async () => {
    // NOTE: an earlier test can leave the guard's own entry as the current one.
    window.history.replaceState(null, "");
    render(<Harness />);
    const before = window.history.length;
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(window.history.length).toBe(before);
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Discard changes?")).toBeNull();
  });

  test("closing a grid that was edited asks before discarding it", async () => {
    render(<Harness />);
    caretAt(DOC.indexOf("Norte"));
    fireEvent.click(await screen.findByRole("button", { name: /Edit table/ }));
    const dialog = await openDialog();
    fireEvent.change(cell(dialog, "Row 1, column 1"), {
      target: { value: "outro" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Discard changes?")).toBeTruthy();
    expect(value()).toBe(DOC);
  });
});
