import { ChevronDown } from "lucide-react";
import { forwardRef, useId } from "react";
import { cn } from "@/client/lib/utils";
import { FieldMessage } from "./FieldMessage";
import { mergeDescribedBy, useFormFieldContext } from "./FormFieldContext";

type SelectProps = React.SelectHTMLAttributes<HTMLSelectElement> & {
  error?: boolean;
  errorMessage?: string;
  helperText?: string;
};

// NOTE: a styled wrapper over the NATIVE <select>, not a custom popover. The
// native control brings keyboard support, type-ahead, mobile pickers and screen
// reader semantics for free, and it renders above everything without a portal.
// Reach for a Radix popover only when the options need rich content.
// Base classes stay in sync with <Input>/<Textarea>; `appearance-none` drops the
// UA arrow so the chevron below can be positioned, and `pr-10` reserves its room.
export const Select = forwardRef<HTMLSelectElement, SelectProps>(
  (
    {
      className,
      error,
      errorMessage,
      helperText,
      children,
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
        <div className="relative">
          <select
            ref={ref}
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
              "h-8 w-full appearance-none rounded-md border border-border-hover bg-bg-tertiary pr-9 pl-2.5 text-sm text-text-primary transition-colors focus:border-border-focus focus:ring-2 focus:ring-accent-soft focus:outline-none disabled:opacity-60",
              { "border-error": hasError },
              className,
            )}
            {...props}
          >
            {children}
          </select>
          <ChevronDown
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 right-2.5 h-4 w-4 -translate-y-1/2 text-text-muted"
          />
        </div>
        <FieldMessage
          id={descriptionId}
          errorMessage={errorMessage}
          helperText={helperText}
        />
      </div>
    );
  },
);

Select.displayName = "Select";
