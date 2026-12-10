import { forwardRef, useId } from "react";
import { cn } from "@/client/lib/utils";
import { FieldMessage } from "./FieldMessage";
import { mergeDescribedBy, useFormFieldContext } from "./FormFieldContext";

type TextareaProps = React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
  error?: boolean;
  errorMessage?: string;
  helperText?: string;
};

// NOTE: the base classes are kept in sync with <Input> on purpose (same border,
// surface, padding, type scale and focus ring), so a form mixing the two lines up.
// Changing one without the other is what drifts them apart.
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  (
    {
      className,
      error,
      errorMessage,
      helperText,
      rows = 5,
      required,
      "aria-describedby": ariaDescribedBy,
      "aria-labelledby": ariaLabelledBy,
      "aria-invalid": ariaInvalid,
      ...props
    },
    ref,
  ) => {
    // NOTE: see <Input>. A wrapping <FormField> contributes its message id and
    // its required/invalid state through context.
    const field = useFormFieldContext();
    const hasError = error || !!errorMessage || !!field?.invalid;
    const descriptionId = useId();
    const hasDescription = !!errorMessage || !!helperText;
    return (
      <div className="w-full">
        <textarea
          ref={ref}
          rows={rows}
          // NOTE: the field's label text IS the name; without this the wrapping
          // <label> would fold this control's own message into it too. Merged with
          // the caller's rather than replaced by it: a caller adding a unit or a
          // prefix to the name should not drop the visible label from it.
          aria-labelledby={mergeDescribedBy(
            field?.labelledById,
            ariaLabelledBy,
          )}
          required={required ?? field?.required}
          // NOTE: the caller's value survives only when the field has nothing to
          // say. A rendered error message outranks an `aria-invalid={false}`.
          aria-invalid={hasError || ariaInvalid}
          aria-describedby={mergeDescribedBy(
            field?.describedById,
            hasDescription && descriptionId,
            ariaDescribedBy,
          )}
          className={cn(
            // NOTE: overflow-x-hidden because a textarea's UA style already wraps
            // (white-space: pre-wrap + overflow-wrap: break-word), so it never needs a
            // horizontal scrollbar, and pinning it off kills the spurious x-scrollbar flash.
            "w-full resize-y overflow-x-hidden rounded-md border border-border-hover bg-bg-tertiary px-2.5 py-1.5 text-sm text-text-primary placeholder-text-placeholder transition-colors focus:border-border-focus focus:ring-2 focus:ring-accent-soft focus:outline-none disabled:opacity-60",
            { "border-error": hasError },
            className,
          )}
          {...props}
        />
        <FieldMessage
          id={descriptionId}
          errorMessage={errorMessage}
          helperText={helperText}
        />
      </div>
    );
  },
);

Textarea.displayName = "Textarea";
