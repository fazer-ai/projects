import type { ComponentType, SVGProps } from "react";
import { useId } from "react";
import { Tooltip } from "@/client/components/Tooltip";
import { cn } from "@/client/lib/utils";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  icon?: ComponentType<SVGProps<SVGSVGElement>>;
}

interface SegmentedControlProps<T extends string> {
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  // NOTE: icon-only segments (#81, the board's list/Kanban toggle): the label stays the radio's
  // accessible name and becomes the tooltip, so it is still announced and still shown on hover.
  hideLabels?: boolean;
  // NOTE: spans the container, the segments sharing its width with the text centered (#98, the
  // board's Display popover). A group that wraps fills every line. Not for icon-only segments.
  fill?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}

// NOTE: a radio group drawn as one segmented pill, for a setting with two to
// four mutually exclusive values. Real radio inputs, so arrow keys move the
// selection and the group is announced as one choice.
// NOTE: without `fill` the pill is as wide as its options in any parent. `inline-flex` alone does not
// hold that: a flex or grid parent blockifies its children (`inline-flex` computes to `flex`), and a
// column flex parent or a grid cell then stretches the group across it, painting its background to the
// edge. `w-fit` gives it its own width, which stretching never overrides, and `max-w-full` still lets
// its segments wrap in a narrow parent (fazer-ai/projects#976).
export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  hideLabels = false,
  fill = false,
  className,
  ...aria
}: SegmentedControlProps<T>) {
  const name = useId();
  return (
    <div
      role="radiogroup"
      aria-label={aria["aria-label"]}
      aria-labelledby={aria["aria-labelledby"]}
      aria-describedby={aria["aria-describedby"]}
      className={cn(
        "max-w-full gap-0.5 rounded-md border border-border bg-bg-tertiary p-0.5",
        {
          "inline-flex w-fit": !fill,
          "flex w-full": fill,
          "flex-wrap": !hideLabels,
          "shrink-0": hideLabels,
        },
        className,
      )}
    >
      {options.map((option) => {
        const selected = option.value === value;
        const Icon = option.icon;
        const segment = (
          <label
            key={option.value}
            data-clickable="true"
            className={cn(
              "inline-flex items-center gap-1.5 rounded-sm text-sm transition-colors focus-within:ring-2 focus-within:ring-border-focus",
              {
                "h-7 px-2.5": !hideLabels,
                "flex-1 justify-center whitespace-nowrap": fill,
                // NOTE: 26px plus the group's padding and border is 32px, the height of the
                // toolbar controls beside it.
                "h-6.5 w-7 justify-center": hideLabels,
                "bg-bg-hover font-medium text-text-primary": selected,
                "text-text-muted hover:text-text-primary": !selected,
              },
            )}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={selected}
              onChange={() => onChange(option.value)}
              className="sr-only"
            />
            {Icon && <Icon className="h-3.5 w-3.5" aria-hidden="true" />}
            <span className={cn({ "sr-only": hideLabels })}>
              {option.label}
            </span>
          </label>
        );
        return hideLabels ? (
          <Tooltip key={option.value} content={option.label}>
            {segment}
          </Tooltip>
        ) : (
          segment
        );
      })}
    </div>
  );
}
