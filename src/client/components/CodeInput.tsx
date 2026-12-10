import {
  type ClipboardEvent,
  forwardRef,
  type KeyboardEvent,
  useImperativeHandle,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/client/lib/utils";

const EMPTY = " ";

export interface CodeInputHandle {
  focus: () => void;
}

interface CodeInputProps {
  // NOTE: one character per box, with a space for an empty one, so a digit
  // deleted from the middle keeps the others in place. `""` clears all boxes.
  value: string;
  onChange: (value: string) => void;
  // NOTE: fires when the last empty box is filled, by typing, pasting or the
  // platform's one-time-code autofill.
  onComplete?: (code: string) => void;
  length?: number;
  disabled?: boolean;
  error?: boolean;
  autoFocus?: boolean;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}

function slots(value: string, length: number): string[] {
  return Array.from({ length }, (_, i) => {
    const char = value[i];
    return char && /\d/.test(char) ? char : EMPTY;
  });
}

// NOTE: one real <input> per digit, so each box is focusable, labelled for a
// screen reader ("digit 3 of 6") and editable on its own. What makes that
// pleasant rather than fiddly is all in the handlers: typing advances,
// Backspace on an empty box steps back and clears, a paste or an autofill of
// the whole code fills every box from any of them, and focusing a box selects
// its digit so typing replaces it.
export const CodeInput = forwardRef<CodeInputHandle, CodeInputProps>(
  (
    {
      value,
      onChange,
      onComplete,
      length = 6,
      disabled,
      error,
      autoFocus,
      "aria-labelledby": ariaLabelledBy,
      "aria-describedby": ariaDescribedBy,
    },
    ref,
  ) => {
    const { t } = useTranslation();
    const inputs = useRef<(HTMLInputElement | null)[]>([]);
    const current = slots(value, length);

    const focusBox = (index: number) => {
      const target = inputs.current[Math.max(0, Math.min(index, length - 1))];
      target?.focus();
      target?.select();
    };

    useImperativeHandle(ref, () => ({
      focus: () => {
        const firstEmpty = slots(value, length).indexOf(EMPTY);
        focusBox(firstEmpty === -1 ? 0 : firstEmpty);
      },
    }));

    const commit = (next: string[]) => {
      const joined = next.join("");
      onChange(joined);
      if (!next.includes(EMPTY)) onComplete?.(joined);
    };

    // NOTE: digits from a paste or an autofill. Six or more replace the whole
    // code wherever the caret was (the usual case: a code copied from the
    // mail); fewer fill from the focused box onwards.
    const fill = (from: number, digits: string) => {
      const next = [...current];
      const start = digits.length >= length ? 0 : from;
      const chars = digits.slice(0, length - start).split("");
      chars.forEach((digit, offset) => {
        next[start + offset] = digit;
      });
      commit(next);
      const after = start + chars.length;
      focusBox(after >= length ? length - 1 : after);
    };

    const handleChange = (index: number, raw: string) => {
      const digits = raw.replace(/\D/g, "");
      if (digits.length === 0) {
        // NOTE: a mobile keyboard can delete without a usable keydown, which
        // arrives here as an empty value.
        if (raw === "") {
          const next = [...current];
          next[index] = EMPTY;
          commit(next);
        }
        return;
      }
      if (digits.length === 1) {
        const next = [...current];
        next[index] = digits;
        commit(next);
        focusBox(index + 1);
        return;
      }
      // NOTE: two characters with the box already filled is a digit typed with
      // the caret after the old one (the selection was lost): keep the new.
      if (digits.length === 2 && current[index] !== EMPTY) {
        const typed =
          digits[0] === current[index] ? digits[1] : (digits[0] as string);
        const next = [...current];
        next[index] = typed as string;
        commit(next);
        focusBox(index + 1);
        return;
      }
      fill(index, digits);
    };

    const handleKeyDown = (index: number, event: KeyboardEvent) => {
      switch (event.key) {
        case "Backspace": {
          event.preventDefault();
          const next = [...current];
          if (current[index] !== EMPTY) {
            next[index] = EMPTY;
            commit(next);
          } else if (index > 0) {
            next[index - 1] = EMPTY;
            commit(next);
            focusBox(index - 1);
          }
          break;
        }
        case "Delete": {
          event.preventDefault();
          const next = [...current];
          next[index] = EMPTY;
          commit(next);
          break;
        }
        case "ArrowLeft":
          event.preventDefault();
          focusBox(index - 1);
          break;
        case "ArrowRight":
          event.preventDefault();
          focusBox(index + 1);
          break;
        case "Home":
          event.preventDefault();
          focusBox(0);
          break;
        case "End":
          event.preventDefault();
          focusBox(length - 1);
          break;
      }
    };

    const handlePaste = (index: number, event: ClipboardEvent) => {
      event.preventDefault();
      const digits = event.clipboardData.getData("text").replace(/\D/g, "");
      if (digits) fill(index, digits);
    };

    return (
      // biome-ignore lint/a11y/useSemanticElements: a fieldset would bring its own border and legend layout; role=group with aria-labelledby is the same semantics
      <div
        role="group"
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        className="flex items-center justify-center gap-2"
      >
        {current.map((char, index) => (
          <input
            // biome-ignore lint/suspicious/noArrayIndexKey: the boxes are positions, not items; they never reorder
            key={index}
            ref={(element) => {
              inputs.current[index] = element;
            }}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            // NOTE: only the first box advertises the one-time code: iOS and
            // Android drop the whole code into it, and handleChange spreads it.
            autoComplete={index === 0 ? "one-time-code" : "off"}
            // biome-ignore lint/a11y/noAutofocus: the code is the only thing to do on this step
            autoFocus={autoFocus && index === 0}
            value={char === EMPTY ? "" : char}
            disabled={disabled}
            aria-invalid={error || undefined}
            aria-label={t(
              "codeInput.digit",
              "Digit {{position}} of {{total}}",
              {
                position: index + 1,
                total: length,
              },
            )}
            onChange={(event) => handleChange(index, event.target.value)}
            onKeyDown={(event) => handleKeyDown(index, event)}
            onPaste={(event) => handlePaste(index, event)}
            onFocus={(event) => event.target.select()}
            className={cn(
              "h-12 w-10 min-w-0 rounded-md border border-border-hover bg-bg-tertiary text-center font-mono text-xl text-text-primary caret-accent transition-colors focus:border-border-focus focus:ring-2 focus:ring-accent-soft focus:outline-none disabled:opacity-60 sm:w-12",
              {
                "border-error": !!error,
                // NOTE: a wider gap in the middle reads as 123 456, the way
                // the mail shows it and people say it out loud.
                "ml-2": index === Math.floor(length / 2),
              },
            )}
          />
        ))}
      </div>
    );
  },
);

CodeInput.displayName = "CodeInput";
