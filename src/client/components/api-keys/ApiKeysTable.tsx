import { useTranslation } from "react-i18next";
import { Badge } from "@/client/components/Badge";
import { Button } from "@/client/components/Button";
import { TimeCell } from "@/client/components/TimeCell";
import { Tooltip } from "@/client/components/Tooltip";
import { useMe } from "@/client/contexts/MeContext";
import { useNow } from "@/client/hooks/useNow";
import type { api } from "@/client/lib/api";
import { cn, formatDateTime } from "@/client/lib/utils";

type KeysResponse = Awaited<
  ReturnType<ReturnType<typeof api.api.v1.agents>["api-keys"]["get"]>
>["data"];

// NOTE: every list of keys (an agent's, the admin oversight's) serializes the same shape
// (`serializeApiKey`), so one row type serves them all. `Extract` drops the `{ error }` member the scope guard adds to every
// /api/v1 response type.
export type ApiKeyRow = Extract<
  NonNullable<KeysResponse>,
  { data: unknown }
>["data"][number];

function keyState(
  key: ApiKeyRow,
  now: number,
): "revoked" | "expired" | "active" {
  if (key.revokedAt) return "revoked";
  if (key.expiresAt && new Date(key.expiresAt).getTime() <= now) {
    return "expired";
  }
  return "active";
}

interface ApiKeysTableProps {
  keys: ApiKeyRow[];
  onRevoke: (key: ApiKeyRow) => void;
}

// NOTE: the settings screen this renders on (SettingsLayout) caps its content column at max-w-3xl
// (768px) beside the section nav, so from a 1280px window up the wrapper has room for the table;
// narrower than that it scrolls inside its own wrapper, with the hint below. `table-layout: fixed` with the widths below is what makes that
// budget deterministic instead of a function of the widest string in each column (see the Name and
// TimeCell notes). The previous version reacted to overflow with `sticky right-0` on Actions; with
// realistic data (2+ keys, one revoked, one with an expiry, a longer name) the table's *natural*
// (auto-layout) width landed close enough to the wrapper's own width that the sticky column, which
// repositions visually without reserving space in the row, painted directly over the Status cell,
// hiding the badge and the header label with no visual sign anything was wrong. Fixed layout makes
// the table's width the sum of these declared percentages, always, regardless of content, which
// removes the condition the bug depended on rather than papering over one instance of it.
// NOTE: 680 and not 700 since the list moved into Settings, Agents (fazer-ai/projects#80): each
// agent's table sits inside the section card, whose padding leaves ~690px beside the nav at 1280, and
// 700 left a few pixels of sideways scroll under every table.
const MIN_TABLE_WIDTH = "min-w-[680px]";

// The key list of an agent (Settings, Agents). It never has a token to show: only the prefix
// identifies a key once it has been created.
export function ApiKeysTable({ keys, onRevoke }: ApiKeysTableProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  // NOTE: the revocation reads the account's zone, as the row's time cells do (Codex r1 on #1004).
  const { timezone } = useMe();
  // NOTE: the page's clock, the one the row's time cells tick on, so "Active" turns "Expired" on the
  // same tick that the expiration reads "1 minute ago" (Codex r2 on #1004).
  const now = useNow();

  return (
    <div>
      <div className="relative overflow-x-auto">
        {/* biome-ignore lint/plugin/require-paged-table: not bounded: one agent's keys, revoked ones included, answered whole by GET /api/v1/agents/:id/api-keys; paging it would change that route and put a pager in each agent's card (fazer-ai/projects#1255) */}
        <table className={cn("w-full table-fixed text-sm", MIN_TABLE_WIDTH)}>
          <thead>
            <tr className="border-b border-border text-left">
              {/* NOTE: Status folded in here (name on top, state badge below) instead of its own
                  column: the two columns this freed up are what let the rest fit at 718px without
                  truncating everything into illegibility. Also why this is now the widest column. */}
              <th className="w-[24%] px-2 py-3 font-medium text-text-secondary">
                {t("apiKeys.name", "Name")}
              </th>
              <th className="w-[16%] px-2 py-3 font-medium text-text-secondary">
                {t("apiKeys.prefix", "Prefix")}
              </th>
              <th className="w-[10%] px-2 py-3 font-medium text-text-secondary">
                {t("apiKeys.scopes", "Scopes")}
              </th>
              <th className="w-[13%] px-2 py-3 font-medium text-text-secondary">
                {t("apiKeys.createdAt", "Created")}
              </th>
              <th className="w-[13%] px-2 py-3 font-medium text-text-secondary">
                {t("apiKeys.lastUsedAt", "Last used")}
              </th>
              <th className="w-[12%] px-2 py-3 font-medium text-text-secondary">
                {t("apiKeys.expiresAt", "Expiration")}
              </th>
              <th className="w-[12%] px-2 py-3">
                <span className="sr-only">{t("admin.actions", "Actions")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {keys.map((key) => {
              const state = keyState(key, now);
              const stateBadge =
                state === "revoked" ? (
                  // NOTE: when, on hover/focus, like every other date in the table.
                  <Tooltip
                    content={formatDateTime(key.revokedAt, locale, timezone)}
                  >
                    <span className="w-fit">
                      <Badge variant="error">
                        {t("apiKeys.revoked", "Revoked")}
                      </Badge>
                    </span>
                  </Tooltip>
                ) : state === "expired" ? (
                  <Badge variant="warning">
                    {t("apiKeys.expired", "Expired")}
                  </Badge>
                ) : (
                  <Badge variant="success">
                    {t("apiKeys.active", "Active")}
                  </Badge>
                );
              // NOTE: an admin key is the one to notice (fazer-ai/projects#80): its row is tinted and
              // its scope badge is the warning tone, so it never reads like an ordinary key.
              const isAdmin = key.scopes.includes("admin");
              return (
                <tr
                  key={key.id}
                  className={cn("border-b border-border/50", {
                    "bg-warning-soft/40": isAdmin && state === "active",
                  })}
                >
                  <td className="px-2 py-3 text-text-primary">
                    {/* NOTE: `min-w-0` on both the flex container and the name span: a flex
                        column's cross-axis children default to `min-width: auto` (as wide as their
                        longest unbreakable run), which silently defeats `truncate`'s overflow-hidden
                        unless overridden. */}
                    <div className="flex min-w-0 flex-col items-start gap-1">
                      <Tooltip content={key.name}>
                        <span className="block max-w-full min-w-0 truncate">
                          {key.name}
                        </span>
                      </Tooltip>
                      {stateBadge}
                    </div>
                  </td>
                  <td className="px-2 py-3">
                    <Tooltip content={key.prefix}>
                      <code className="block max-w-full truncate font-mono text-xs text-text-secondary">
                        {key.prefix}
                      </code>
                    </Tooltip>
                  </td>
                  <td className="px-2 py-3">
                    <div className="flex flex-wrap gap-1">
                      {key.scopes.map((scope) => (
                        <Badge
                          key={scope}
                          variant={scope === "admin" ? "warning" : undefined}
                        >
                          {scope}
                        </Badge>
                      ))}
                      {key.instanceOperator && (
                        <Badge variant="warning">
                          {t("apiKeys.instanceOperatorBadge", "operator")}
                        </Badge>
                      )}
                    </div>
                  </td>
                  <td className="px-2 py-3 text-text-secondary">
                    <TimeCell value={key.createdAt} />
                  </td>
                  <td className="px-2 py-3 text-text-secondary">
                    <TimeCell
                      value={key.lastUsedAt}
                      empty={t("apiKeys.neverUsed", "Never")}
                    />
                  </td>
                  <td className="px-2 py-3 text-text-secondary">
                    <TimeCell
                      value={key.expiresAt}
                      empty={t("apiKeys.noExpiry", "Does not expire")}
                    />
                  </td>
                  <td className="px-2 py-3 text-right">
                    {state !== "revoked" && (
                      <Button
                        variant="danger"
                        size="sm"
                        onClick={() => onRevoke(key)}
                        aria-label={t(
                          "apiKeys.revokeNamed",
                          "Revoke {{name}}",
                          { name: key.name },
                        )}
                      >
                        {t("apiKeys.revoke", "Revoke")}
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {/* NOTE: visible, not just a scrollbar: at a narrow viewport the fixed layout above still
          needs `overflow-x-auto` to reach every column (there just is not enough room for seven,
          even truncated), and a plain scrollbar gives no hint that anything is off-screen, less so
          on macOS/trackpad where it does not render at all until touched. Placed below the table,
          never over it, so it can never repeat the sticky-column bug this replaced (covering real
          content). `xl:hidden` because the fixed-width table (see MIN_TABLE_WIDTH) only fits beside the
          settings section nav from a 1280px window up. */}
      <p className="mt-2 text-xs text-text-muted xl:hidden">
        {t("apiKeys.scrollHint", "Scroll sideways to see every column →")}
      </p>
    </div>
  );
}
