import {
  cloneElement,
  isValidElement,
  type ReactNode,
  useId,
  useMemo,
} from "react";
import { cn } from "@/client/lib/utils";
import {
  FormFieldContext,
  type FormFieldContextValue,
  mergeDescribedBy,
} from "./FormFieldContext";

// NOTE: a native control passed straight in (`<FormField><input /></FormField>`)
// cannot read FormFieldContext, so everything the context carries would be
// decorative: the message would be announced nowhere, and `required`/`invalid`
// would exist only as pixels. Inject it into the element instead.
//
// Restricted to these three tags on purpose. A native wrapper (`<div>`) would
// take `required` as an invalid DOM attribute, and a COMPOSITE child is either
// one of our controls, which reads the context and merges it with its own
// props, or something that owns its accessibility itself.
const NATIVE_CONTROLS = new Set(["input", "select", "textarea"]);

function wireNativeControl(children: ReactNode, field: FormFieldContextValue) {
  if (!isValidElement(children)) return children;
  if (typeof children.type !== "string") return children;
  if (!NATIVE_CONTROLS.has(children.type)) return children;
  const own = children.props as {
    "aria-labelledby"?: string;
    "aria-describedby"?: string;
    "aria-invalid"?: boolean | string;
    required?: boolean;
  };
  return cloneElement(children, {
    "aria-labelledby": mergeDescribedBy(
      field.labelledById,
      own["aria-labelledby"],
    ),
    "aria-describedby": mergeDescribedBy(
      field.describedById,
      own["aria-describedby"],
    ),
    "aria-invalid": field.invalid || own["aria-invalid"],
    required: own.required ?? field.required,
  } as Partial<typeof own>);
}

// NOTE: as a constant, not JSX text — the noJsxLiterals rule treats a bare glyph in
// markup as untranslated copy. It is aria-hidden anyway: the requirement reaches
// assistive tech through the control's own `required` attribute, which this field
// hands down via context (see FormFieldContext).
const REQUIRED_MARK = "*";

interface FormFieldProps {
  label: ReactNode;
  children: ReactNode;
  helperText?: ReactNode;
  error?: string | null;
  required?: boolean;
  className?: string;
  // NOTE: for a field whose children are NOT a single focusable control (a row of
  // buttons, several inputs, a list with an "Add" action). See the note below.
  group?: boolean;
}

// Label + control + (error | helper text) stack. By default the whole thing is a
// <label>, so clicking the text focuses the control inside it (Input, Textarea and
// Select all forward to a real element).
//
// NOTE: two halves of the same problem, both solved through FormFieldContext.
// The accessible-name algorithm walks the whole <label> subtree, so anything
// rendered next to the control is read as part of the field's NAME. So (1) this
// field's own message renders OUTSIDE the label and the control points
// aria-describedby at it, and (2) the control points aria-labelledby at the label
// text, which pins its name to exactly that and keeps a message the control
// renders ITSELF (its own `helperText`/`errorMessage`, which is inside the label
// because the control is) out of the name. Either one alone leaves a way for a
// validation message to rename the field instead of describing it. The same
// context carries `required`/`invalid` down.
//
// NOTE: pass `group` when the children are not one focusable control. A <label>
// forwards a click on its text to the FIRST focusable descendant, so on a field
// holding a list plus an "Add" button, clicking the title would add a row. `group`
// renders a <div role="group"> with the title as a plain <span> linked through
// aria-labelledby: the grouping is still announced, the click does nothing.
export function FormField({
  label,
  children,
  helperText,
  error,
  required,
  className,
  group,
}: FormFieldProps) {
  const labelId = useId();
  const messageId = useId();
  const showError = !!error;
  const hasMessage = showError || !!helperText;

  const field = useMemo<FormFieldContextValue>(
    () => ({
      // NOTE: in `group` mode the wrapper carries aria-labelledby/aria-describedby
      // itself (there is no single control to point at), so neither id is handed
      // down. A control inside would otherwise take the group's title as its own
      // name and announce the same message twice.
      labelledById: group ? undefined : labelId,
      describedById: hasMessage && !group ? messageId : undefined,
      required,
      invalid: showError,
    }),
    [group, hasMessage, labelId, messageId, required, showError],
  );

  const title = (
    <span id={labelId} className="text-sm font-medium text-text-secondary">
      {label}
      {required && (
        <span aria-hidden="true" className="ml-0.5 text-error">
          {REQUIRED_MARK}
        </span>
      )}
    </span>
  );

  const message = hasMessage ? (
    <span
      id={messageId}
      className={cn("text-xs", {
        "text-error": showError,
        "text-text-muted": !showError,
      })}
    >
      {showError ? error : helperText}
    </span>
  ) : null;

  if (group) {
    return (
      <FormFieldContext.Provider value={field}>
        {/* biome-ignore lint/a11y/useSemanticElements: <fieldset>/<legend> carries UA border and legend-layout baggage this lightweight stacked field does not want; role="group" + aria-labelledby gives the same semantics. */}
        <div
          role="group"
          aria-labelledby={labelId}
          aria-describedby={hasMessage ? messageId : undefined}
          className={cn("flex flex-col gap-1.5", className)}
        >
          {title}
          {children}
          {message}
        </div>
      </FormFieldContext.Provider>
    );
  }

  return (
    <FormFieldContext.Provider value={field}>
      <div className={cn("flex flex-col gap-1.5", className)}>
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the control arrives as children (a real input/select/textarea); the rule cannot see through composition. */}
        <label className="flex flex-col gap-1.5">
          {title}
          {wireNativeControl(children, field)}
        </label>
        {message}
      </div>
    </FormFieldContext.Provider>
  );
}
