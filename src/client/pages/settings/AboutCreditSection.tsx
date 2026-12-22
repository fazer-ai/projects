import { ExternalLink, Scale } from "lucide-react";
import { useCallback, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { DataBoundary, Skeleton } from "@/client/components";
import { EmptyState } from "@/client/components/EmptyState";
import { api } from "@/client/lib/api";
import { TEMPLATE_NAME } from "@/client/lib/brand";
import { SettingsRow, SettingsSection } from "./SettingsSection";

type Notice = NonNullable<
  Awaited<ReturnType<typeof api.api.about.dependencies.get>>["data"]
>["dependencies"][number];

const SKELETON_KEYS = ["dep-0", "dep-1", "dep-2"];

type LoadNotices = () => Promise<{
  data: { dependencies: Notice[] } | null;
  error: { status: number } | null;
}>;

const loadFromApi: LoadNotices = () => api.api.about.dependencies.get();

// NOTE: the template's credit and the licence notices of the direct production dependencies, the
// discreet credit LICENSE 5.3 describes. It ships on, and a derived project may keep, change or
// drop it (LICENSE 5.2 and 5.3): delete this file and its line in SettingsAboutPage, and the rest
// of the page stands on its own. docs/pwa.md lists the other pieces (the menu item, the API
// route, the generator meta, the build step).
// `loadNotices` is the request, swappable so a test does not stub the api module, which
// mock.module would replace for every other file in the run (docs/testing.md).
export function AboutCreditSection({
  loadNotices = loadFromApi,
}: {
  loadNotices?: LoadNotices;
} = {}) {
  const { t } = useTranslation();
  const countId = useId();
  const [notices, setNotices] = useState<Notice[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data, error } = await loadNotices();
      if (error || !data) {
        setErrorStatus(error?.status ?? 0);
        return;
      }
      setErrorStatus(null);
      setNotices(data.dependencies);
    } catch {
      setErrorStatus(0);
    } finally {
      setLoading(false);
    }
  }, [loadNotices]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <SettingsSection title={t("settings.aboutCredit", "Credits")}>
        <SettingsRow
          label={
            <a
              href="https://fazer.ai"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 hover:underline"
            >
              {t("settings.aboutBuiltWith", "Built with {{product}}", {
                product: TEMPLATE_NAME,
              })}
              <ExternalLink
                className="h-3.5 w-3.5 text-text-muted"
                aria-hidden="true"
              />
            </a>
          }
        />
      </SettingsSection>

      <SettingsSection
        title={t("settings.aboutNotices", "Open source licenses")}
        description={t(
          "settings.aboutNoticesHint",
          "The app's direct dependencies, with the version installed in this build and the license each one is distributed under.",
        )}
      >
        <DataBoundary
          loading={loading}
          error={errorStatus !== null || (!loading && !notices)}
          errorStatus={errorStatus}
          errorLabel={t(
            "settings.aboutNoticesLoadError",
            "Could not load the licenses.",
          )}
          onRetry={load}
          skeleton={
            <div className="space-y-2 px-4 py-3">
              {SKELETON_KEYS.map((key) => (
                <Skeleton key={key} className="h-5 w-full" />
              ))}
            </div>
          }
        >
          {notices && notices.length === 0 && (
            <EmptyState
              compact
              icon={Scale}
              title={t("settings.aboutNoticesEmptyTitle", "No licenses listed")}
              description={t(
                "settings.aboutNoticesEmpty",
                "The list is generated when the app is built.",
              )}
            />
          )}
          {notices && notices.length > 0 && (
            // NOTE: about forty rows; the table scrolls inside a box bounded by the viewport, with the
            // header stuck to its top, so the page keeps its length (Gabriel's call on #425). The count
            // above says how long the list is; the box is a focusable region so a keyboard scrolls it.
            <div>
              <p
                id={countId}
                className="border-b border-border px-4 py-2.5 text-xs text-text-muted"
              >
                {t("settings.aboutNoticesCount", "{{count}} dependencies", {
                  count: notices.length,
                })}
              </p>
              <section
                aria-labelledby={countId}
                // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must take focus so a keyboard can scroll it (WCAG 2.1.1)
                tabIndex={0}
                className="max-h-[60dvh] overflow-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
              >
                {/* biome-ignore lint/plugin/require-paged-table: the dependencies the build ships with, fixed per release and read in one scrolling box */}
                <table className="w-full text-sm">
                  <thead className="sticky top-0 z-10 bg-bg-secondary">
                    <tr className="border-b border-border text-left">
                      <th className="px-4 py-2.5 font-medium text-text-secondary">
                        {t("settings.aboutPackage", "Package")}
                      </th>
                      <th className="px-4 py-2.5 font-medium text-text-secondary">
                        {t("settings.aboutVersion", "Version")}
                      </th>
                      <th className="px-4 py-2.5 font-medium text-text-secondary">
                        {t("settings.aboutLicense", "License")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {notices.map((dep) => (
                      <tr
                        key={dep.name}
                        className="border-b border-border/50 last:border-b-0"
                      >
                        <td className="px-4 py-2 wrap-anywhere text-text-primary">
                          {dep.name}
                        </td>
                        <td className="px-4 py-2 font-mono text-xs text-text-secondary">
                          {dep.version}
                        </td>
                        <td className="px-4 py-2 text-text-secondary">
                          {dep.license ||
                            t("settings.aboutLicenseUnknown", "Not declared")}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            </div>
          )}
        </DataBoundary>
      </SettingsSection>
    </>
  );
}
