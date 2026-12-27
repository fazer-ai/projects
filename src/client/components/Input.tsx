import { Eye, EyeOff } from "lucide-react";
import { forwardRef, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/client/lib/utils";
import { FieldMessage } from "./FieldMessage";
import { mergeDescribedBy, useFormFieldContext } from "./FormFieldContext";

type BaseInputProps = Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  "type"
> & {
  error?: boolean;
  errorMessage?: string;
  helperText?: string;
};

// NOTE: a password field has to say which password it holds (bunfire#297): a toggle defaulting to
// `new-password` is how a login form tells password managers to suggest a new password instead of
// filling the saved one. Required, so no call site can leave it to a default.
// fazer-ai/projects#853: `secret` is a masked value that is no sign-in password (a token, a key), which
// they must neither fill, generate nor save.
type PasswordToggleInputProps = BaseInputProps & {
  showPasswordToggle: true;
  type: "password";
} & (
    | { secret: true; autoComplete?: never }
    | { secret?: false; autoComplete: "current-password" | "new-password" }
  );

type RegularInputProps = BaseInputProps & {
  showPasswordToggle?: false;
  secret?: false;
  type?: React.InputHTMLAttributes<HTMLInputElement>["type"];
};

type InputProps = PasswordToggleInputProps | RegularInputProps;

// NOTE: what 1Password, LastPass, Bitwarden and Dashlane read, in that order. `autocomplete="off"`
// alone does not stop them on a masked field.
const PASSWORD_MANAGER_IGNORE = {
  "data-1p-ignore": "",
  "data-lpignore": "true",
  "data-bwignore": "",
  "data-form-type": "other",
} as const;

export const Input = forwardRef<HTMLInputElement, InputProps>(
  (
    {
      className,
      error,
      errorMessage,
      helperText,
      showPasswordToggle,
      type,
      autoComplete,
      secret,
      required,
      "aria-describedby": ariaDescribedBy,
      "aria-labelledby": ariaLabelledBy,
      "aria-invalid": ariaInvalid,
      ...props
    },
    ref,
  ) => {
    const { t } = useTranslation();
    // NOTE: a wrapping <FormField> owns the label, the message and the required
    // state; merge them in rather than letting either side win, so the control is
    // correct whether it is used bare or inside a field.
    const field = useFormFieldContext();
    const hasError = error || !!errorMessage || !!field?.invalid;
    const descriptionId = useId();
    const hasDescription = !!errorMessage || !!helperText;
    const [showPassword, setShowPassword] = useState(false);

    return (
      <div className="w-full">
        <div className="relative">
          <input
            ref={ref}
            type={showPasswordToggle && showPassword ? "text" : type}
            autoComplete={secret ? "off" : autoComplete}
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
              "h-8 w-full rounded-md border border-border-hover bg-bg-tertiary px-2.5 text-sm text-text-primary placeholder-text-placeholder transition-colors focus:border-border-focus focus:ring-2 focus:ring-accent-soft focus:outline-none disabled:opacity-60",
              { "border-error": hasError, "pr-10": !!showPasswordToggle },
              className,
            )}
            {...(secret ? PASSWORD_MANAGER_IGNORE : undefined)}
            {...props}
          />
          {showPasswordToggle && (
            <button
              type="button"
              onClick={() => setShowPassword(!showPassword)}
              className="absolute top-1/2 right-3 -translate-y-1/2 text-text-muted hover:text-text-primary"
              tabIndex={-1}
              aria-label={
                secret
                  ? showPassword
                    ? t("common.hideValue", "Hide value")
                    : t("common.showValue", "Show value")
                  : showPassword
                    ? t("common.hidePassword", "Hide password")
                    : t("common.showPassword", "Show password")
              }
            >
              {showPassword ? (
                <EyeOff className="h-4 w-4" />
              ) : (
                <Eye className="h-4 w-4" />
              )}
            </button>
          )}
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

Input.displayName = "Input";
