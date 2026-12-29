import { Gauge } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { DataBoundary } from "@/client/components/DataBoundary";
import { EmptyState } from "@/client/components/EmptyState";
import { Skeleton } from "@/client/components/Skeleton";
import { UsageBar } from "@/client/components/UsageBar";
import { api } from "@/client/lib/api";
import { cn } from "@/client/lib/utils";
import { formatDecimalBytes } from "@/shared/bytes";
import { SettingsRow, SettingsSection } from "./SettingsSection";

type UsageResponse = Awaited<
  ReturnType<typeof api.api.v1.organization.usage.get>
>["data"];
type Usage = Extract<NonNullable<UsageResponse>, { requests: unknown }>;

const ROW_SKELETON_KEYS = ["usage-0", "usage-1", "usage-2", "usage-3"];

// Settings → Usage (fazer-ai/projects#697 and #804, docs/saas.md, section 4.5): the organization
// against its limits, for every member, read only. Seats, storage, the agents of the member who owns
// the most, the request budget (one per person), and the member's own API requests of the last 30
// days with the ones the budget refused. An owner or admin also sees the requests of every person. On an
// installation with no plans the limits are the ones its operator configured, and "no limit" where
// none is set.
export function SettingsUsagePage() {
  const { t, i18n } = useTranslation();
  const [usage, setUsage] = useState<Usage | null>(null);
  const [loading, setLoading] = useState(true);
  // NOTE: a retry shown in place of the error keeps Retry busy until it answers, so a slow one is
  // not clicked again into concurrent reads.
  const [retrying, setRetrying] = useState(false);
  const [loadError, setLoadError] = useState<{ status: number | null } | null>(
    null,
  );
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    try {
      const { data, error } = await api.api.v1.organization.usage.get();
      if (requestId !== requestIdRef.current) return;
      if (error || !data || !("requests" in data)) {
        setLoadError({ status: error?.status ?? null });
        return;
      }
      setLoadError(null);
      setUsage(data);
    } catch {
      if (requestId === requestIdRef.current) setLoadError({ status: null });
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
        setRetrying(false);
      }
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const count = (value: number) => value.toLocaleString(i18n.language);
  const bytes = (value: number) => formatDecimalBytes(value, i18n.language);
  const noLimit = t("settings.usage.noLimit", "no limit");

  return (
    <DataBoundary
      loading={loading}
      error={loadError !== null}
      errorStatus={loadError?.status ?? null}
      errorLabel={t("settings.usage.loadError", "Could not load the usage.")}
      onRetry={() => {
        setRetrying(true);
        void load();
      }}
      retrying={retrying}
      isEmpty={usage === null}
      skeleton={
        <div className="flex flex-col gap-2">
          {ROW_SKELETON_KEYS.map((key) => (
            <Skeleton key={key} className="h-12 w-full" />
          ))}
        </div>
      }
      empty={
        <EmptyState
          icon={Gauge}
          title={t("settings.usage.loadError", "Could not load the usage.")}
        />
      }
    >
      {usage && (
        <>
          <SettingsSection
            title={t("settings.usage.title", "Usage")}
            description={t(
              "settings.usage.hint",
              "This organization against its limits. Everyone in it sees this page.",
            )}
          >
            <SettingsRow
              label={t("settings.usage.seats", "Seats")}
              description={t(
                "settings.usage.seatsHint",
                "Owners, admins and members, and the open invites for them, which reserve a seat until answered. Read-only guests and agents are not seats.",
              )}
            >
              <span className="text-sm text-text-secondary tabular-nums">
                {usage.seats.allowed === null
                  ? t(
                      "settings.usage.seatsNoLimit",
                      "In use: {{occupied}}, reserved: {{reserved}}, no limit",
                      {
                        occupied: count(usage.seats.occupied),
                        reserved: count(usage.seats.reserved),
                      },
                    )
                  : t(
                      "settings.usage.seatsOf",
                      "In use: {{occupied}}, reserved: {{reserved}}, of {{allowed}}",
                      {
                        occupied: count(usage.seats.occupied),
                        reserved: count(usage.seats.reserved),
                        allowed: count(usage.seats.allowed),
                      },
                    )}
              </span>
            </SettingsRow>
            <SettingsRow
              stacked={usage.storage.allowedBytes !== null}
              label={t("settings.usage.storage", "File storage")}
              description={t(
                "settings.usage.storageHint",
                "The files attached to tasks, trash included until it is emptied.",
              )}
            >
              {usage.storage.allowedBytes === null ? (
                <span className="text-sm text-text-secondary tabular-nums">
                  {t("settings.usage.usedNoLimit", "{{used}}, no limit", {
                    used: bytes(usage.storage.usedBytes),
                  })}
                </span>
              ) : (
                <UsageBar
                  storage
                  label={t("settings.usage.storage", "File storage")}
                  used={usage.storage.usedBytes}
                  allowed={usage.storage.allowedBytes}
                  text={t("settings.usage.usedOf", "{{used}} of {{allowed}}", {
                    used: bytes(usage.storage.usedBytes),
                    allowed: bytes(usage.storage.allowedBytes),
                  })}
                />
              )}
            </SettingsRow>
            <SettingsRow
              label={t("settings.usage.agents", "Agents per person")}
              description={t(
                "settings.usage.agentsHint",
                "Active agents of the member who has the most, against what one person may have.",
              )}
            >
              <span className="text-sm text-text-secondary tabular-nums">
                {t("settings.usage.usedOf", "{{used}} of {{allowed}}", {
                  used: count(usage.agents.highestPerPerson),
                  allowed: count(usage.agents.allowedPerPerson),
                })}
              </span>
            </SettingsRow>
            <SettingsRow
              label={t(
                "settings.usage.budgetPerPerson",
                "API requests per minute, per person",
              )}
              description={t(
                "settings.usage.budgetPerPersonHint",
                "What the keys and connected apps of one person's agents may make together. Each person has their own, so one person's agents never slow anyone else's. Over it they wait a few seconds; the app in the browser never counts.",
              )}
            >
              <span className="text-sm text-text-secondary tabular-nums">
                {usage.requests.perMinutePerPerson === null
                  ? noLimit
                  : count(usage.requests.perMinutePerPerson)}
              </span>
            </SettingsRow>
          </SettingsSection>
          <RequestsByDay usage={usage} />
          {usage.requests.people !== null && (
            <RequestsByPerson people={usage.requests.people} />
          )}
        </>
      )}
    </DataBoundary>
  );
}

function RequestsByDay({ usage }: { usage: Usage }) {
  const { t, i18n } = useTranslation();
  const count = (value: number) => value.toLocaleString(i18n.language);
  const days = usage.requests.days;
  const total = days.reduce((sum, day) => sum + day.requests, 0);
  const refused = days.reduce((sum, day) => sum + day.refused, 0);
  const peak = Math.max(1, ...days.map((day) => day.requests));
  // NOTE: the days are UTC dates (the fold counts by them), shown as such so a day never shifts.
  const dayLabel = (day: string) =>
    new Date(`${day}T12:00:00Z`).toLocaleDateString(i18n.language, {
      day: "2-digit",
      month: "2-digit",
      timeZone: "UTC",
    });
  // NOTE: newest first in the table, the order someone looking for "what happened today" reads.
  const listed = [...days].reverse().filter((day) => day.requests > 0);

  return (
    <SettingsSection
      title={t("settings.usage.myRequestsTitle", "Your API requests by day")}
      description={t(
        "settings.usage.myRequestsHint",
        "Your agents over the last 30 days, by UTC day: {{total}} requests, {{refused}} refused by your per-minute budget.",
        { total: count(total), refused: count(refused) },
      )}
    >
      {listed.length > 0 && (
        <div className="px-4 py-3.5">
          <div
            role="img"
            aria-label={t(
              "settings.usage.chartLabel",
              "Requests per day over the last 30 days, from {{first}} to {{last}}",
              {
                first: dayLabel(days[0]?.day ?? ""),
                last: dayLabel(days[days.length - 1]?.day ?? ""),
              },
            )}
            className="flex h-16 items-end gap-0.5"
          >
            {days.map((day) => (
              <div
                key={day.day}
                className="flex h-full min-w-0 flex-1 flex-col justify-end"
              >
                <div
                  className={cn("w-full rounded-sm", {
                    "bg-accent-solid": day.refused === 0,
                    "bg-warning-solid": day.refused > 0,
                  })}
                  style={{ height: `${(day.requests / peak) * 100}%` }}
                />
              </div>
            ))}
          </div>
        </div>
      )}
      {listed.length === 0 ? (
        <EmptyState
          compact
          icon={Gauge}
          title={t(
            "settings.usage.noRequests",
            "No API requests in the last 30 days",
          )}
        />
      ) : (
        // biome-ignore lint/plugin/require-paged-table: one row per day of the last 30 days, a fixed window
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-text-muted">
              <th scope="col" className="px-4 py-2 font-medium">
                {t("settings.usage.day", "Day")}
              </th>
              <th scope="col" className="px-4 py-2 text-right font-medium">
                {t("settings.usage.requests", "Requests")}
              </th>
              <th scope="col" className="px-4 py-2 text-right font-medium">
                {t("settings.usage.refused", "Refused")}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {listed.map((day) => (
              <tr key={day.day}>
                <td className="px-4 py-2 text-text-secondary">
                  {dayLabel(day.day)}
                </td>
                <td className="px-4 py-2 text-right text-text-primary tabular-nums">
                  {count(day.requests)}
                </td>
                <td
                  className={cn(
                    "px-4 py-2 text-right text-text-secondary tabular-nums",
                    { "font-medium text-warning": day.refused > 0 },
                  )}
                >
                  {count(day.refused)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </SettingsSection>
  );
}

type PersonUsage = NonNullable<Usage["requests"]["people"]>[number];

// NOTE: fazer-ai/projects#804. Every person with API requests in the 30 days, for an owner or admin
// (the API sends `people` only to them): who used how much of their own budget, and on how many days
// it refused them.
function RequestsByPerson({ people }: { people: PersonUsage[] }) {
  const { t, i18n } = useTranslation();
  const count = (value: number) => value.toLocaleString(i18n.language);
  return (
    <SettingsSection
      title={t("settings.usage.peopleTitle", "API requests by person")}
      description={t(
        "settings.usage.peopleHint",
        "Each person's agents over the last 30 days. Only owners and admins see this list.",
      )}
    >
      {people.length === 0 ? (
        <EmptyState
          compact
          icon={Gauge}
          title={t(
            "settings.usage.noRequests",
            "No API requests in the last 30 days",
          )}
        />
      ) : (
        // biome-ignore lint/plugin/require-paged-table: not bounded: one row per person whose agents called the API in the last 30 days, people who left included, answered whole by the usage read; paging it would change GET /api/v1/organization/usage (fazer-ai/projects#1255)
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-text-muted">
              <th scope="col" className="px-4 py-2 font-medium">
                {t("settings.usage.person", "Person")}
              </th>
              <th scope="col" className="px-4 py-2 text-right font-medium">
                {t("settings.usage.requests", "Requests")}
              </th>
              <th scope="col" className="px-4 py-2 text-right font-medium">
                {t("settings.usage.refused", "Refused")}
              </th>
              <th scope="col" className="px-4 py-2 text-right font-medium">
                {t("settings.usage.refusedDays", "Days refused")}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {people.map((person) => (
              <tr key={person.id}>
                <td className="px-4 py-2 [overflow-wrap:anywhere] text-text-secondary">
                  <span className="text-text-primary">
                    {person.name ?? person.handle ?? person.id}
                  </span>
                  {person.handle && (
                    <span className="ml-2 text-text-muted">
                      {`@${person.handle}`}
                    </span>
                  )}
                </td>
                <td className="px-4 py-2 text-right text-text-primary tabular-nums">
                  {count(person.requests)}
                </td>
                <td
                  className={cn(
                    "px-4 py-2 text-right text-text-secondary tabular-nums",
                    { "font-medium text-warning": person.refused > 0 },
                  )}
                >
                  {count(person.refused)}
                </td>
                <td
                  className={cn(
                    "px-4 py-2 text-right text-text-secondary tabular-nums",
                    { "font-medium text-warning": person.refusedDays > 0 },
                  )}
                >
                  {count(person.refusedDays)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </SettingsSection>
  );
}
