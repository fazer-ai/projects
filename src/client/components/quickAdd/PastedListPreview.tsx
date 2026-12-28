import { CalendarDays, Repeat, X } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  Avatar,
  OptionGlyph,
  type QuickAddDateValue,
  useDateValueLabel,
} from "@/client/components/quickAdd/QuickAddFields";
import type { QuickAddSources } from "@/client/components/quickAdd/useQuickAddSources";
import { LabelDot } from "@/client/components/tasks/LabelDot";
import {
  PriorityIcon,
  usePriorityLabel,
} from "@/client/components/tasks/TaskRow";
import { describeRecurrence } from "@/client/lib/recurrenceText";

// The tasks a pasted list will become (fazer-ai/projects#1558): one row per line, with what was read in
// it, what stops it, and an × that takes it out.

export interface PastedRow {
  key: string;
  title: string;
  // null when it goes where every other line goes, which the dialog says once.
  projectId: string | null;
  date: QuickAddDateValue | null;
  recurrence: string | null;
  priority: number;
  assigneeIds: string[];
  labelIds: string[];
  // Why it cannot be created, or why creating it failed.
  error?: string;
}

function Value({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1 text-xs text-text-secondary">
      {icon}
      <span className="truncate first-letter:uppercase">{children}</span>
    </span>
  );
}

export function PastedListPreview({
  rows,
  sources,
  today,
  locale,
  onRemove,
  disabled,
}: {
  rows: readonly PastedRow[];
  sources: QuickAddSources;
  today: string;
  locale: string;
  onRemove: (key: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const priorityLabel = usePriorityLabel();
  const dateLabel = useDateValueLabel(today, locale);
  return (
    <ul
      aria-label={t("quickCapture.list.label", "Tasks to create")}
      className="divide-y divide-border rounded-lg border border-border"
    >
      {rows.map((row) => {
        const project = sources.projectOptions.find(
          (option) => option.id === row.projectId,
        );
        const date = row.date && dateLabel(row.date);
        return (
          <li key={row.key} className="flex items-start gap-2 py-2 pr-2 pl-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm break-words text-text-primary">
                {row.title}
              </p>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 empty:hidden">
                {project && (
                  <Value icon={<OptionGlyph option={project} />}>
                    {project.title}
                  </Value>
                )}
                {date && (
                  <Value
                    icon={
                      <CalendarDays
                        className="h-3.5 w-3.5 shrink-0"
                        aria-hidden="true"
                      />
                    }
                  >
                    {date}
                  </Value>
                )}
                {row.recurrence && (
                  <Value
                    icon={
                      <Repeat
                        className="h-3.5 w-3.5 shrink-0"
                        aria-hidden="true"
                      />
                    }
                  >
                    {describeRecurrence({ rrule: row.recurrence }, t, locale)}
                  </Value>
                )}
                {row.priority > 0 && (
                  <Value icon={<PriorityIcon priority={row.priority} />}>
                    {priorityLabel(row.priority)}
                  </Value>
                )}
                {row.assigneeIds.map((id) => {
                  const person = sources.personById.get(id);
                  return (
                    person && (
                      <Value key={id} icon={<Avatar person={person} />}>
                        {person.name ?? person.handle}
                      </Value>
                    )
                  );
                })}
                {row.labelIds.map((id) => {
                  const label = sources.labels.find((item) => item.id === id);
                  return (
                    label && (
                      <Value key={id} icon={<LabelDot color={label.color} />}>
                        {label.title}
                      </Value>
                    )
                  );
                })}
              </div>
              {row.error && (
                <p className="mt-1 text-xs text-error">{row.error}</p>
              )}
            </div>
            <button
              type="button"
              disabled={disabled}
              aria-label={t("quickCapture.list.remove", "Remove {{title}}", {
                title: row.title,
              })}
              onClick={() => onRemove(row.key)}
              className="-my-0.5 shrink-0 rounded-md p-1.5 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary disabled:opacity-50"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
