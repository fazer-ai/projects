import { createContext, useContext } from "react";

// NOTE: what a <FormField> hands down to the control it wraps. Internal, like
// <FieldMessage>: it is the wiring between a field and its control, not a
// primitive to compose on its own.
//
// Three things must cross that boundary or they are decorative only:
//   - the label id, so the control takes its accessible NAME from the label text
//     and nothing else. The field wraps everything in a <label> for click-to-focus,
//     and the accessible-name algorithm walks that whole subtree: without this,
//     any message rendered next to the control (the control's own <FieldMessage>,
//     for one) is read as part of the field's name, so a validation update renames
//     the field ("Email Enter a valid address") instead of describing it;
//   - the message id, so the control DESCRIBES itself with the field's message
//     (aria-describedby) rather than that text going unannounced;
//   - `required` / `invalid`, which live on the control in the accessibility
//     tree. An asterisk in the label is aria-hidden decoration; without this the
//     requirement is announced nowhere and native validation accepts an empty value.
export interface FormFieldContextValue {
  labelledById?: string;
  describedById?: string;
  required?: boolean;
  invalid?: boolean;
}

export const FormFieldContext = createContext<FormFieldContextValue | null>(
  null,
);

export function useFormFieldContext() {
  return useContext(FormFieldContext);
}

// NOTE: aria-describedby is a space-separated id LIST, so a control's own
// message, its field's, and anything the CALLER points at (a character counter,
// a format hint) compose instead of one overwriting the others. The caller's id
// has to be destructured out of the props rather than left in the trailing
// spread, or it would land on the element last and silently drop the messages
// this control renders itself.
export function mergeDescribedBy(
  ...ids: (string | undefined | null | false)[]
) {
  const list = ids.filter((id): id is string => !!id);
  return list.length > 0 ? list.join(" ") : undefined;
}
