import type { ReactNode, Ref } from "react";
import { useId } from "react";
import { cn } from "@/client/lib/utils";

// NOTE: one titled group of settings. The rows share a single bordered surface
// and are separated by hairlines, the layout GitHub and Linear use for
// settings, so a page reads as a list of decisions rather than a stack of
// unrelated cards.
export function SettingsSection({
  title,
  description,
  notice,
  children,
  footer,
  ref,
}: {
  title: string;
  description?: string;
  // NOTE: something about the whole section to know before its rows, between the title and them.
  notice?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  // NOTE: the section a table measures to fit its page on screen (`useFitPageSize`).
  ref?: Ref<HTMLElement>;
}) {
  const headingId = useId();
  return (
    // NOTE: a size container, so rows and their controls lay out by the width
    // the section actually gets (the settings nav and an expanded sidebar can
    // leave far less than the viewport suggests), never by `sm:`.
    <section
      ref={ref}
      aria-labelledby={headingId}
      className="@container flex flex-col gap-3"
    >
      <div>
        <h2
          id={headingId}
          className="text-base font-semibold text-text-primary"
        >
          {title}
        </h2>
        {description && (
          <p className="mt-0.5 text-sm text-text-muted">{description}</p>
        )}
      </div>
      {notice && (
        <p
          role="note"
          className="rounded-md border border-border bg-bg-tertiary px-3 py-2 text-sm text-text-primary"
        >
          {notice}
        </p>
      )}
      <div className="overflow-hidden rounded-lg border border-border bg-bg-secondary">
        <div className="divide-y divide-border">{children}</div>
        {footer && (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border bg-bg-primary/40 px-4 py-3">
            {footer}
          </div>
        )}
      </div>
    </section>
  );
}

// NOTE: label and description on the left, the control on the right; stacked
// when the section is narrower than 32rem. Size a control's wrapper with the
// same container variant (`@lg:w-64`), never `sm:`, or it will not fit.
// Pass `labelId` through to the control (aria-labelledby)
// when the control is not a native input wrapped by a <label>.
export function SettingsRow({
  label,
  labelId,
  description,
  children,
  stacked = false,
  pageRow = false,
}: {
  label: ReactNode;
  labelId?: string;
  description?: ReactNode;
  children?: ReactNode;
  stacked?: boolean;
  // NOTE: a row of a table paged by number, which `useFitPageSize` measures.
  pageRow?: boolean;
}) {
  return (
    <div
      data-page-row={pageRow || undefined}
      className={cn("flex flex-col gap-3 px-4 py-3.5", {
        "@lg:flex-row @lg:items-center @lg:justify-between @lg:gap-6": !stacked,
      })}
    >
      <div className="min-w-0">
        <div
          id={labelId}
          className="text-sm font-medium wrap-anywhere text-text-primary"
        >
          {label}
        </div>
        {description && (
          <div className="mt-0.5 text-sm text-text-muted">{description}</div>
        )}
      </div>
      {children && (
        <div
          className={cn("min-w-0", {
            "@lg:shrink-0": !stacked,
          })}
        >
          {children}
        </div>
      )}
    </div>
  );
}
