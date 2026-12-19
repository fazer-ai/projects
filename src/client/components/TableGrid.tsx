import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Plus,
  Table as TableIcon,
  X,
} from "lucide-react";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import {
  Modal,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import { usePortalContainer } from "@/client/components/PortalContainer";
import * as PopoverPrimitive from "@/client/components/RadixPopover";
import {
  blockFromClipboard,
  escapeMarkdownText,
  fillFrom,
  fitTable,
  oneLine,
  type TableAlign,
  type TableModel,
} from "@/client/lib/markdownTable";
import { cn } from "@/client/lib/utils";

// NOTE: fazer-ai/projects#524. The markdown editor's table tools: a size picker for a new table and
// a dialog that edits a table cell by cell, both writing a GFM table back to the text. A cell is one
// line and the first row is the header, which is all a markdown table holds; the grid offers nothing
// the text would drop when the table is written.

export const PICKER_ROWS = 6;
// NOTE: a grid is for a table a person edits cell by cell; a block that would grow it past this is
// refused and left for the text, where a paste writes it whole.
export const MAX_GRID_CELLS = 2_000;

// NOTE: a column is as wide as its longest cell, between these, and a longer cell wraps onto more
// lines of its own (it is still one line of the table); the grid scrolls sideways past the dialog.
const MIN_COLUMN_CH = 8;
const MAX_COLUMN_CH = 32;

function columnWidthsCh(rows: string[][]): number[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, k) => {
      widths[k] = Math.max(widths[k] ?? MIN_COLUMN_CH, [...cell].length);
    });
  }
  return widths.map((w) => Math.min(MAX_COLUMN_CH, w));
}

// NOTE: where `field-sizing` is missing (Firefox), the rows a wrapped cell needs, estimated.
function cellLines(value: string, widthCh: number): number {
  return Math.max(1, Math.ceil([...value].length / widthCh));
}
const PREVIEW_CAP = 200_000;
export const PICKER_COLUMNS = 8;
const ARROW_STEPS: Record<string, readonly [number, number]> = {
  ArrowRight: [0, 1],
  ArrowLeft: [0, -1],
  ArrowDown: [1, 0],
  ArrowUp: [-1, 0],
};
const PICKER_CELLS = Array.from(
  { length: PICKER_ROWS * PICKER_COLUMNS },
  (_, i) => {
    const rows = Math.floor(i / PICKER_COLUMNS) + 1;
    const columns = (i % PICKER_COLUMNS) + 1;
    return { rows, columns, key: `${rows}x${columns}` };
  },
);

export function emptyTable(rows: number, columns: number): TableModel {
  return {
    rows: Array.from({ length: rows }, () => Array(columns).fill("")),
    aligns: Array(columns).fill(null),
  };
}

function useTableSize() {
  const { t } = useTranslation();
  return (rows: number, columns: number) =>
    t("markdown.table.size", "{{rows}} × {{columns}}", {
      rows: t("markdown.table.rows", "{{count}} rows", { count: rows }),
      columns: t("markdown.table.columns", "{{count}} columns", {
        count: columns,
      }),
    });
}

export function TableSizePicker({
  open,
  onOpenChange,
  onPick,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (rows: number, columns: number) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const portalContainer = usePortalContainer();
  const size = useTableSize();
  const [hover, setHover] = useState({ rows: 3, columns: 3 });
  const gridRef = useRef<HTMLDivElement>(null);
  const picked = useRef<{ rows: number; columns: number } | null>(null);

  const focusCell = (rows: number, columns: number) => {
    gridRef.current
      ?.querySelector<HTMLButtonElement>(
        `[data-rows="${rows}"][data-columns="${columns}"]`,
      )
      ?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const step = ARROW_STEPS[event.key];
    if (!step) return;
    event.preventDefault();
    const [down, right] = step;
    const rows = Math.min(PICKER_ROWS, Math.max(1, hover.rows + down));
    const columns = Math.min(
      PICKER_COLUMNS,
      Math.max(1, hover.columns + right),
    );
    setHover({ rows, columns });
    focusCell(rows, columns);
  };

  return (
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (next) setHover({ rows: 3, columns: 3 });
        onOpenChange(next);
      }}
    >
      <PopoverPrimitive.Trigger asChild>{children}</PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal container={portalContainer}>
        <PopoverPrimitive.Content
          align="end"
          sideOffset={4}
          aria-label={t("markdown.table.pickSize", "Table size")}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            focusCell(3, 3);
          }}
          // NOTE: the grid opens once the picker has handed the focus back to its trigger, so the
          // dialog returns it there on close, not to a button that is gone (Codex r10 on #527).
          onCloseAutoFocus={() => {
            const size = picked.current;
            picked.current = null;
            if (size) onPick(size.rows, size.columns);
          }}
          className="z-(--z-popover) flex flex-col gap-2 rounded-lg border border-border bg-bg-secondary p-2 shadow-lg data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
        >
          <div ref={gridRef} className="grid grid-cols-8 gap-1">
            {PICKER_CELLS.map(({ rows, columns, key }) => {
              const lit = rows <= hover.rows && columns <= hover.columns;
              return (
                <button
                  key={key}
                  type="button"
                  data-rows={rows}
                  data-columns={columns}
                  tabIndex={
                    rows === hover.rows && columns === hover.columns ? 0 : -1
                  }
                  aria-label={size(rows, columns)}
                  onKeyDown={onKeyDown}
                  onMouseEnter={() => setHover({ rows, columns })}
                  onFocus={() => setHover({ rows, columns })}
                  onClick={() => {
                    picked.current = { rows, columns };
                    onOpenChange(false);
                  }}
                  className={cn("h-4 w-4 rounded-sm border", {
                    "border-accent bg-accent-soft": lit,
                    "border-border-hover bg-bg-tertiary": !lit,
                  })}
                />
              );
            })}
          </div>
          <p
            aria-hidden="true"
            className="text-center text-xs text-text-muted tabular-nums"
          >
            {size(hover.rows, hover.columns)}
          </p>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

export interface TableGridPayload {
  model: TableModel;
  editing: boolean;
  // NOTE: a grid opened again on a draft the editor refused once it had closed keeps the table it
  // first opened on as its clean state, and shows why (Codex r14 on #527).
  baseline?: TableModel;
  error?: string;
}

const ALIGN_ICONS = {
  left: AlignLeft,
  center: AlignCenter,
  right: AlignRight,
} as const;

export function TableGridDialog({
  modal,
  onConfirm,
}: {
  modal: ModalController<TableGridPayload>;
  // NOTE: answers why the table could not be written (too long for the field), or null once written.
  onConfirm: (table: TableModel, payload: TableGridPayload) => string | null;
}) {
  const { t } = useTranslation();
  const [model, setModel] = useState<TableModel>(emptyTable(1, 1));
  const [initial, setInitial] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const gridRef = useRef<HTMLTableElement>(null);
  const pendingFocus = useRef<{ row: number; column: number } | null>(null);
  // NOTE: the dialog stays clickable through its exit animation (docs/modals.md), so a second click
  // on Insert would write the table twice; the latch holds until the next open (Codex r2 on #527).
  const confirmed = useRef(false);

  useOnModalOpen(modal, () => {
    const start = modal.payload?.model ?? emptyTable(3, 3);
    setModel(start);
    setInitial(JSON.stringify(modal.payload?.baseline ?? start));
    setError(modal.payload?.error ?? null);
    confirmed.current = false;
    pendingFocus.current = { row: modal.payload?.editing ? 1 : 0, column: 0 };
    setLoaded(true);
    return () => setLoaded(false);
  });

  // NOTE: a frame later, after the dialog's own open focus (its close button) has run.
  useEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    const frame = requestAnimationFrame(() => {
      pendingFocus.current = null;
      const row = Math.min(target.row, model.rows.length - 1);
      const column = Math.min(target.column, (model.rows[0]?.length ?? 1) - 1);
      gridRef.current
        ?.querySelector<HTMLTextAreaElement>(
          `textarea[data-row="${row}"][data-column="${column}"]`,
        )
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  });

  const columns = model.rows[0]?.length ?? 0;
  const markdown =
    fitTable(model, PREVIEW_CAP) ??
    t("markdown.table.previewTooLong", "Too long to show here.");
  // NOTE: only once this opening's model and baseline are set together; before that, the previous
  // opening's state would read as an edit and arm the Back guard (Codex r15 on #527).
  const dirty = modal.isOpen && loaded && JSON.stringify(model) !== initial;
  const widths = useMemo(() => columnWidthsCh(model.rows), [model.rows]);

  const update = (
    next: TableModel,
    focus?: { row: number; column: number },
  ) => {
    if (focus) pendingFocus.current = focus;
    setError(null);
    setModel(next);
  };
  const setCell = (row: number, column: number, value: string) =>
    update({
      ...model,
      rows: model.rows.map((r, i) =>
        i === row ? r.map((c, k) => (k === column ? value : c)) : r,
      ),
    });
  // NOTE: the grid never grows past what it will open again (Codex r5 on #527).
  const growthRefused = (rowCount: number, columnCount: number) => {
    if (rowCount * columnCount <= MAX_GRID_CELLS) return false;
    setError(
      t(
        "markdown.table.gridFull",
        "The grid holds at most {{max}} cells. Edit a larger table in the text.",
        { max: MAX_GRID_CELLS },
      ),
    );
    return true;
  };
  const addRow = (focusColumn = 0) => {
    if (growthRefused(model.rows.length + 1, columns)) return;
    update(
      { ...model, rows: [...model.rows, Array(columns).fill("")] },
      { row: model.rows.length, column: focusColumn },
    );
  };
  const addColumn = () => {
    if (growthRefused(model.rows.length, columns + 1)) return;
    update(
      {
        rows: model.rows.map((r) => [...r, ""]),
        aligns: [...model.aligns, null],
      },
      { row: 0, column: columns },
    );
  };
  const removeRow = (row: number) =>
    update(
      { ...model, rows: model.rows.filter((_, i) => i !== row) },
      { row: row - 1, column: 0 },
    );
  const removeColumn = (column: number) =>
    update(
      {
        rows: model.rows.map((r) => r.filter((_, k) => k !== column)),
        aligns: model.aligns.filter((_, k) => k !== column),
      },
      { row: 0, column: Math.max(0, column - 1) },
    );
  const setAlign = (column: number, align: TableAlign) =>
    update({
      ...model,
      aligns: model.aligns.map((a, k) =>
        k === column ? (a === align ? null : align) : a,
      ),
    });

  const confirm = () => {
    const payload = modal.payload;
    if (!payload || confirmed.current) return;
    const refusal = onConfirm(model, payload);
    if (refusal) {
      setError(refusal);
      return;
    }
    confirmed.current = true;
    modal.close();
  };

  const focusCell = (row: number, column: number) => {
    const input = gridRef.current?.querySelector<HTMLTextAreaElement>(
      `textarea[data-row="${row}"][data-column="${column}"]`,
    );
    input?.focus();
    input?.select();
  };

  const onCellKeyDown = (
    event: KeyboardEvent<HTMLTextAreaElement>,
    row: number,
    column: number,
  ) => {
    // NOTE: an IME's Enter picks a candidate; it is not the grid's to move on (Codex r1 on #527).
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const last = model.rows.length - 1;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      confirm();
    } else if (event.key === "Tab" && !event.shiftKey) {
      event.preventDefault();
      if (column < columns - 1) focusCell(row, column + 1);
      else if (row < last) focusCell(row + 1, 0);
      else addRow();
    } else if (event.key === "Tab" && event.shiftKey) {
      if (row === 0 && column === 0) return;
      event.preventDefault();
      if (column > 0) focusCell(row, column - 1);
      else focusCell(row - 1, columns - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (row < last) focusCell(row + 1, column);
      else addRow(column);
    } else if (event.key === "ArrowDown" && row < last) {
      event.preventDefault();
      focusCell(row + 1, column);
    } else if (event.key === "ArrowUp" && row > 0) {
      event.preventDefault();
      focusCell(row - 1, column);
    }
  };

  // NOTE: a block from a spreadsheet fills from this cell; any other text with a line break goes in
  // on one line, a space where each break was, since an input would drop the breaks silently.
  const onCellPaste = (
    event: ClipboardEvent<HTMLTextAreaElement>,
    row: number,
    column: number,
  ) => {
    const html = event.clipboardData.getData("text/html");
    const plain = event.clipboardData.getData("text/plain");
    // NOTE: a spreadsheet always puts HTML on the clipboard, so plain lines of text whose only tabs
    // are in the whitespace at their edges are a fragment, not a block of cells (#529). One line
    // with a tab at an edge stays a row with an empty cell (Codex r1 on #533).
    const inner = plain.trim();
    const block =
      !html.trim() && /[\r\n]/.test(inner) && !inner.includes("\t")
        ? null
        : blockFromClipboard({ html, plain });
    if (block) {
      event.preventDefault();
      // NOTE: measured before the grid is laid out, so a tall block over a wide table is refused
      // without building the rectangle it would make (Codex r1 on #527).
      let blockWidth = 0;
      for (const pasted of block) {
        blockWidth = Math.max(blockWidth, pasted.length);
      }
      const height = Math.max(model.rows.length, row + block.length);
      const width = Math.max(model.rows[0]?.length ?? 0, column + blockWidth);
      if (height * width > MAX_GRID_CELLS) {
        setError(
          t(
            "markdown.table.gridTooBig",
            "These cells would make the grid larger than {{max}} cells. Paste them into the text instead, where they go in as a whole table.",
            { max: MAX_GRID_CELLS },
          ),
        );
        return;
      }
      const cells = block.map((pasted) => pasted.map(escapeMarkdownText));
      update(fillFrom(model, row, column, cells), { row, column });
      return;
    }
    if (!/[\r\n]/.test(plain)) return;
    event.preventDefault();
    const input = event.currentTarget;
    const start = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, start);
    const after = input.value.slice(input.selectionEnd ?? input.value.length);
    // NOTE: whitespace at either end of the fragment (a space, a tab or a break) is one space where
    // it meets the cell's text, and the caret goes after the paste, not to the end of the cell
    // (Codex r11 on #527, #529).
    let text = oneLine(plain).trim();
    if (before && /^[ \t\r\n]/.test(plain)) text = ` ${text}`;
    if (after && /[ \t\r\n]$/.test(plain)) text = `${text} `;
    setCell(row, column, before + text + after);
    const caret = start + text.length;
    requestAnimationFrame(() => input.setSelectionRange(caret, caret));
  };

  const editing = modal.payload?.editing ?? false;

  return (
    <Modal
      modal={modal}
      size="xl"
      title={
        editing
          ? t("markdown.table.editTitle", "Edit table")
          : t("markdown.table.newTitle", "New table")
      }
      unsavedChanges={dirty}
      footer={({ requestClose }) => (
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={requestClose}>
            {t("common.cancel", "Cancel")}
          </Button>
          <Button onClick={confirm}>
            {editing
              ? t("markdown.table.update", "Update table")
              : t("markdown.table.insert", "Insert table")}
          </Button>
        </div>
      )}
    >
      <div className="flex flex-col gap-3">
        <div className="relative max-w-full overflow-x-auto">
          {/* biome-ignore lint/plugin/require-paged-table: the markdown editor's cell grid of the one table being edited, not a list read from the server */}
          <table ref={gridRef} className="border-separate border-spacing-0">
            <thead>
              <tr>
                <td />
                {model.aligns.map((align, column) => (
                  <th
                    // biome-ignore lint/suspicious/noArrayIndexKey: a column is its position
                    key={`col-${column}`}
                    scope="col"
                    className="px-1 pb-1 font-normal"
                  >
                    <div className="flex items-center justify-center gap-1">
                      {/* biome-ignore lint/a11y/useSemanticElements: a group of toggle buttons, not a form fieldset */}
                      <div
                        role="group"
                        aria-label={t(
                          "markdown.table.alignColumn",
                          "Alignment of column {{column}}",
                          { column: column + 1 },
                        )}
                        className="flex overflow-hidden rounded-md border border-border"
                      >
                        {(["left", "center", "right"] as const).map((a) => {
                          const Icon = ALIGN_ICONS[a];
                          return (
                            <button
                              key={a}
                              type="button"
                              aria-pressed={align === a}
                              aria-label={
                                a === "left"
                                  ? t("markdown.table.alignLeft", "Align left")
                                  : a === "center"
                                    ? t("markdown.table.alignCenter", "Center")
                                    : t(
                                        "markdown.table.alignRight",
                                        "Align right",
                                      )
                              }
                              onClick={() => setAlign(column, a)}
                              className={cn(
                                "grid h-6 w-6 place-items-center transition-colors",
                                {
                                  "bg-accent-soft text-accent": align === a,
                                  "text-text-muted hover:bg-bg-hover hover:text-text-primary":
                                    align !== a,
                                },
                              )}
                            >
                              <Icon
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                              />
                            </button>
                          );
                        })}
                      </div>
                      <button
                        type="button"
                        disabled={columns === 1}
                        aria-label={t(
                          "markdown.table.removeColumn",
                          "Remove column {{column}}",
                          { column: column + 1 },
                        )}
                        onClick={() => removeColumn(column)}
                        className="grid h-6 w-6 place-items-center rounded-md text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {model.rows.map((cells, row) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a row is its position
                <tr key={`row-${row}`}>
                  <th scope="row" className="pr-1 text-right font-normal">
                    {row === 0 ? (
                      <span className="text-2xs tracking-wide text-text-muted uppercase">
                        {t("markdown.table.headerRow", "Header")}
                      </span>
                    ) : (
                      <button
                        type="button"
                        aria-label={t(
                          "markdown.table.removeRow",
                          "Remove row {{row}}",
                          { row },
                        )}
                        onClick={() => removeRow(row)}
                        className="grid h-6 w-6 place-items-center rounded-md text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </th>
                  {cells.map((value, column) => (
                    <td
                      // biome-ignore lint/suspicious/noArrayIndexKey: a cell is its position
                      key={`cell-${row}-${column}`}
                      className={cn("border-r border-b border-border-hover", {
                        "border-t": row === 0,
                        "border-l": column === 0,
                      })}
                    >
                      <textarea
                        data-row={row}
                        data-column={column}
                        value={value}
                        rows={cellLines(value, widths[column] ?? MIN_COLUMN_CH)}
                        onChange={(event) =>
                          setCell(
                            row,
                            column,
                            event.target.value.replace(/[\r\n]+/g, " "),
                          )
                        }
                        onKeyDown={(event) => onCellKeyDown(event, row, column)}
                        onPaste={(event) => onCellPaste(event, row, column)}
                        aria-label={
                          row === 0
                            ? t(
                                "markdown.table.headerCell",
                                "Header, column {{column}}",
                                { column: column + 1 },
                              )
                            : t(
                                "markdown.table.bodyCell",
                                "Row {{row}}, column {{column}}",
                                { row, column: column + 1 },
                              )
                        }
                        style={{
                          textAlign: model.aligns[column] ?? "left",
                          minWidth: `calc(${widths[column] ?? MIN_COLUMN_CH}ch + 1rem)`,
                          maxWidth: `calc(${MAX_COLUMN_CH}ch + 1rem)`,
                        }}
                        className={cn(
                          "block field-sizing-content w-full resize-none bg-transparent px-2 py-1.5 text-sm text-text-primary tabular-nums outline-none focus:bg-bg-secondary focus:ring-2 focus:ring-border-focus focus:ring-inset",
                          { "bg-bg-tertiary font-medium": row === 0 },
                        )}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" onClick={() => addRow()}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {t("markdown.table.addRow", "Row")}
          </Button>
          <Button variant="secondary" size="sm" onClick={addColumn}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {t("markdown.table.addColumn", "Column")}
          </Button>
        </div>
        {error && (
          <p role="alert" className="text-sm text-error">
            {error}
          </p>
        )}
        <p className="text-xs text-text-muted">
          {t(
            "markdown.table.gridHelp",
            "Tab moves to the next cell and adds a row after the last one; Enter goes down. The first row is the header. Each cell is one line of text, which is all a markdown table holds. Pasting cells from a spreadsheet into a cell fills from it.",
          )}
        </p>
        <details className="text-xs">
          <summary className="text-text-muted">
            {t(
              "markdown.table.markdownOut",
              "Markdown that goes into the text",
            )}
          </summary>
          <pre className="relative mt-2 max-w-full overflow-x-auto rounded-md bg-bg-tertiary px-3 py-2 font-mono text-text-secondary">
            {markdown}
          </pre>
        </details>
      </div>
    </Modal>
  );
}

export function TableButtonIcon() {
  return <TableIcon className="h-3.5 w-3.5" aria-hidden="true" />;
}
