import { useTranslation } from "react-i18next";
import { PROJECT_COLORS } from "@/client/lib/projects";
import { cn } from "@/client/lib/utils";
import { ProjectColorDot } from "./ProjectColorDot";

// NOTE: A radio group of swatches for a form (the create modal). Native radios give arrow-key
// selection and a single tab stop for free; the swatch is only what they look like.
export function ProjectColorPicker({
  value,
  onChange,
  name,
  labelledBy,
  disabled,
}: {
  value: string | null;
  onChange: (color: string | null) => void;
  name: string;
  labelledBy?: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const options = [
    { value: null, label: t("projects.colors.none", "No color") },
    ...PROJECT_COLORS.map((color) => ({
      value: color.value as string,
      // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments in src/client/lib/projects.ts
      label: t(color.labelKey),
    })),
  ];

  return (
    <div
      role="radiogroup"
      aria-labelledby={labelledBy}
      className="flex flex-wrap gap-1.5"
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <label
            key={option.value ?? "none"}
            data-clickable={disabled ? undefined : "true"}
            className={cn(
              "relative flex h-7 w-7 items-center justify-center rounded-full border-2 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-border-focus",
              {
                "border-text-primary": selected,
                "border-transparent hover:border-border-hover": !selected,
                "opacity-50": !!disabled,
              },
            )}
          >
            {/* NOTE: the radio covers the whole swatch, invisible, so a click anywhere on it (a
                pointer or a test driving the page) lands on the control itself. */}
            <input
              type="radio"
              name={name}
              className="absolute inset-0 m-0 cursor-[inherit] appearance-none rounded-full disabled:cursor-not-allowed"
              checked={selected}
              disabled={disabled}
              onChange={() => onChange(option.value)}
              aria-label={option.label}
            />
            <ProjectColorDot
              color={option.value}
              className="pointer-events-none h-4 w-4"
            />
          </label>
        );
      })}
    </div>
  );
}
