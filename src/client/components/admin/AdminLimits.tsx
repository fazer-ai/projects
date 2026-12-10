import { HardDrive } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Card } from "@/client/components/Card";
import { DataBoundary } from "@/client/components/DataBoundary";
import { EmptyState } from "@/client/components/EmptyState";
import { Skeleton } from "@/client/components/Skeleton";
import { api } from "@/client/lib/api";
import { formatDecimalBytes } from "@/shared/bytes";

type LimitsResponse = Awaited<
  ReturnType<typeof api.api.admin.limits.get>
>["data"];
type Limits = Extract<NonNullable<LimitsResponse>, { storage: unknown }>;

const ROW_SKELETON_KEYS = ["limits-0", "limits-1"];

// The instance's limits on the Admin page (fazer-ai/projects#694): the ceiling of an organization's
// attachments in the bucket, and the agents one person may own. Read only: both come from
// environment variables read at boot, so the card names the variable and its effective value, and
// changing one is a restart with a new value, like DATABASE_POOL_MAX.
// NOTE: fazer-ai/projects#818. Below them, the bytes the whole instance holds, and no list per
// organization: an organization's usage belongs to its own settings. In `single` the total is
// organization 1's usage.
export function AdminLimits() {
  const { t, i18n } = useTranslation();
  const [limits, setLimits] = useState<Limits | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ status: number | null } | null>(
    null,
  );
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    try {
      const { data, error } = await api.api.admin.limits.get();
      if (requestId !== requestIdRef.current) return;
      if (error || !data || !("storage" in data)) {
        setLoadError({ status: error?.status ?? null });
        return;
      }
      setLoadError(null);
      setLimits(data);
    } catch {
      if (requestId === requestIdRef.current) setLoadError({ status: null });
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // NOTE: powers of 1000, like the byte count the operator wrote in the variable: 1000000 reads
  // "1 MB" here and in the upload's refusal, not "977 KB".
  const bytes = (value: number) => formatDecimalBytes(value, i18n.language);
  const count = (value: number) => value.toLocaleString(i18n.language);
  const budget = limits?.requestBudget as Limits["requestBudget"] | undefined;

  return (
    <Card>
      <h2 className="font-semibold text-text-primary">
        {t("admin.limits.title", "Limits")}
      </h2>
      <p className="mt-1 mb-4 text-sm text-text-muted">
        {t(
          "admin.limits.hint",
          "Set by environment variables, read when the server starts. To change one, set the variable and restart the server.",
        )}
      </p>
      <DataBoundary
        loading={loading}
        error={loadError !== null}
        errorStatus={loadError?.status ?? null}
        errorLabel={t("admin.limits.loadError", "Could not load the limits.")}
        onRetry={() => void load()}
        isEmpty={limits === null}
        skeleton={
          <div className="flex flex-col gap-2">
            {ROW_SKELETON_KEYS.map((key) => (
              <Skeleton key={key} className="h-12 w-full" />
            ))}
          </div>
        }
        empty={
          <EmptyState
            icon={HardDrive}
            title={t("admin.limits.loadError", "Could not load the limits.")}
          />
        }
      >
        {limits && (
          <div className="flex flex-col gap-4">
            {/* NOTE: a variable's name has no space to break at, and beside the Admin's side column a
                third of the card is narrower than the longest (Codex r19 and r20 on #986). */}
            <dl className="grid grid-cols-1 gap-3 wrap-anywhere sm:grid-cols-2 lg:grid-cols-3">
              <div className="rounded-lg bg-bg-tertiary p-3">
                <dt className="text-sm text-text-secondary">
                  {t("admin.limits.agentsPerPerson", "Agents per person")}
                </dt>
                <dd className="mt-1 text-lg font-semibold text-text-primary">
                  {limits.agentsPerPerson.value}
                </dd>
                <dd className="mt-1 text-xs text-text-muted">
                  <code>{limits.agentsPerPerson.variable}</code>
                </dd>
                <dd className="mt-1 text-xs text-text-muted">
                  {t(
                    "admin.limits.agentsPerPersonHint",
                    "Active agents one person may own, the default agent included. Deactivated agents do not count.",
                  )}
                </dd>
              </div>
              {/* NOTE: fazer-ai/projects#697 and #804 (Codex r5 on #787). During a rolling deploy this page may
                  be answered by a replica from before the budget, whose answer has no `requestBudget`;
                  the card is left out then, not the page. */}
              {budget && (
                <div className="rounded-lg bg-bg-tertiary p-3">
                  <dt className="text-sm text-text-secondary">
                    {t(
                      "admin.limits.requestBudgetPerPerson",
                      "API requests per person",
                    )}
                  </dt>
                  <dd className="mt-1 text-lg font-semibold text-text-primary">
                    {budget.perMinute === null
                      ? t("admin.limits.noBudget", "No budget")
                      : t("admin.limits.perMinute", "{{value}} per minute", {
                          value: budget.perMinute.toLocaleString(i18n.language),
                        })}
                  </dd>
                  <dd className="mt-1 text-xs text-text-muted">
                    <code>{budget.variable}</code>
                  </dd>
                  <dd className="mt-1 text-xs text-text-muted">
                    {t(
                      "admin.limits.requestBudgetPerPersonHint",
                      "What the API keys and connected apps of one person's agents may make together in an organization, REST and MCP. Each person has their own. Empty means no budget. Over it they get a 429 and wait. Browser sessions and the export never count.",
                    )}
                  </dd>
                </div>
              )}
              <div className="rounded-lg bg-bg-tertiary p-3">
                <dt className="text-sm text-text-secondary">
                  {t(
                    "admin.limits.storagePerOrganization",
                    "File storage per organization",
                  )}
                </dt>
                <dd className="mt-1 text-lg font-semibold text-text-primary">
                  {limits.storage.allowedBytes === null
                    ? t("admin.limits.noCeiling", "No ceiling")
                    : bytes(limits.storage.allowedBytes)}
                </dd>
                <dd className="mt-1 text-xs text-text-muted">
                  <code>{limits.storage.variable}</code>
                  {limits.storage.allowedBytes !== null && (
                    <>
                      {" = "}
                      <span className="tabular-nums">
                        {t("admin.limits.rawBytes", "{{value}} bytes", {
                          value: count(limits.storage.allowedBytes),
                        })}
                      </span>
                    </>
                  )}
                </dd>
                <dd className="mt-1 text-xs text-text-muted">
                  {t(
                    "admin.limits.storagePerOrganizationHint",
                    "In bytes; empty means no ceiling. Counts the files still stored, trash included until the cleanup deletes them.",
                  )}
                </dd>
              </div>
              {/* NOTE: fazer-ai/projects#861. The links of the sign-up, login, /setup and About screens. An older replica during a rollout answers without them. */}
              {limits.legal &&
                [
                  {
                    key: "terms",
                    entry: limits.legal.terms,
                    label: t("admin.limits.termsUrl", "Terms of Use"),
                  },
                  {
                    key: "privacy",
                    entry: limits.legal.privacy,
                    label: t("admin.limits.privacyUrl", "Privacy Policy"),
                  },
                ].map(({ key, entry, label }) => (
                  <div
                    key={key}
                    className="rounded-lg bg-bg-tertiary p-3 sm:col-span-2"
                  >
                    <dt className="text-sm text-text-secondary">{label}</dt>
                    <dd className="mt-1 text-sm font-medium break-all text-text-primary">
                      {entry.url ?? t("admin.limits.legalNone", "Not set")}
                    </dd>
                    <dd className="mt-1 text-xs text-text-muted">
                      <code>{entry.variable}</code>
                    </dd>
                    <dd className="mt-1 text-xs text-text-muted">
                      {t(
                        "admin.limits.legalHint",
                        "Linked from the sign-up, login, first-run setup and About screens. Empty means no link.",
                      )}
                    </dd>
                  </div>
                ))}
            </dl>
            {!limits.attachmentsConfigured && (
              <p className="text-sm text-text-muted">
                {t(
                  "admin.limits.attachmentsOff",
                  "File attachments are not configured on this server, so nothing is stored yet.",
                )}
              </p>
            )}
            {/* NOTE: fazer-ai/projects#818. An older replica during a rollout answers without the total. */}
            {limits.attachmentsConfigured &&
              typeof limits.storage.storedBytes === "number" && (
                <p className="text-sm text-text-secondary">
                  {t(
                    "admin.limits.storedOnInstance",
                    "Stored on this instance, all organizations together: {{stored}}",
                    { stored: bytes(limits.storage.storedBytes) },
                  )}
                </p>
              )}
          </div>
        )}
      </DataBoundary>
    </Card>
  );
}
