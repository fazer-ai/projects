import { Terminal } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentClientIcon } from "@/client/components/agents/AgentClientIcon";
import { Button } from "@/client/components/Button";
import { Card } from "@/client/components/Card";
import { DataBoundary } from "@/client/components/DataBoundary";
import { FormField } from "@/client/components/FormField";
import { Input } from "@/client/components/Input";
import { useUnsavedChanges } from "@/client/components/Modal";
import { Skeleton } from "@/client/components/Skeleton";
import { useToast } from "@/client/components/Toast";
import { useResource } from "@/client/hooks/useResource";
import {
  fetchResumeTemplates,
  patchResumeTemplates,
} from "@/client/lib/agentSessions";
import { errorMessage } from "@/client/lib/utils";
import {
  defaultResumeTemplate,
  KNOWN_AGENT_CLIENTS,
  OTHER_AGENT_CLIENT,
  platformOfUserAgent,
  RESUME_TEMPLATE_MAX,
  type ResumeTemplateProblem,
  renderResumeCommand,
  resumeTemplateProblem,
} from "@/shared/agent-sessions";

// NOTE: fazer-ai/projects#1033 (docs/agent-sessions.md). The command each agent client's sessions
// are reopened with, which the task's "Copy" button copies and the projects CLI runs. A field left
// empty is the default for this platform; only what the person typed is stored.

const CLIENTS = [...KNOWN_AGENT_CLIENTS, OTHER_AGENT_CLIENT] as const;

// NOTE: what the preview fills in, so the person sees where the id and the directory land.
const EXAMPLE_ID = "5d2dafb1-a66e-4194-9662-bd4121918f59";
const EXAMPLE_CWD = { posix: "/home/you/work/site", windows: "C:\\work\\site" };

export function ResumeTemplatesCard() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const saved = useResource(fetchResumeTemplates, []);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const platform = platformOfUserAgent(
    typeof navigator === "undefined" ? "" : navigator.userAgent,
  );

  useEffect(() => {
    if (saved.data) setDraft({ ...saved.data });
  }, [saved.data]);

  const stored = saved.data ?? {};
  const changed = CLIENTS.filter(
    (client) => (draft[client] ?? "").trim() !== (stored[client] ?? ""),
  );
  useUnsavedChanges(changed.length > 0);
  // NOTE: the server's own rule (`resumeTemplateProblem`), checked here so the field says it first.
  const problemOf = (client: string): ResumeTemplateProblem | null => {
    const value = (draft[client] ?? "").trim();
    return value === "" ? null : resumeTemplateProblem(value);
  };
  const broken = CLIENTS.filter((client) => problemOf(client) !== null);

  const label = (client: string) =>
    client === "claude-code"
      ? "Claude Code"
      : client === "codex"
        ? "Codex"
        : t("agentSessions.otherClients", "Other clients");

  const save = async () => {
    setSaving(true);
    try {
      const patch = Object.fromEntries(
        changed.map((client) => {
          const value = (draft[client] ?? "").trim();
          return [client, value === "" ? null : value];
        }),
      );
      // NOTE: the PATCH answers the whole saved map, which is the new baseline: a reread that
      // failed would leave the form dirty over what is already saved (Codex r7 on #1037).
      const after = await patchResumeTemplates(patch);
      saved.setData(() => after);
      showToast(t("agentSessions.saved", "Commands saved"), "success");
    } catch (error) {
      showToast(
        errorMessage(
          t,
          error,
          t("agentSessions.saveFailed", "Could not save the commands."),
        ),
        "error",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <h2 className="flex items-center gap-2 font-semibold text-text-primary">
        <Terminal className="h-4 w-4 text-text-muted" aria-hidden="true" />
        {t("agentSessions.settingsTitle", "Reopening agent sessions")}
      </h2>
      <p className="mt-1 mb-4 text-sm text-text-muted">
        {t(
          "agentSessions.settingsHint",
          "With the fazer.ai projects plugin installed in Claude Code or Codex, each task lists the sessions of yours that worked on it, with a button that copies the command to reopen one. Only you see them. Write the command your terminal uses: {id} is the session and {cwd} its folder, already quoted for the shell. Empty uses the default.",
        )}
      </p>
      <DataBoundary
        loading={saved.loading && !saved.data}
        error={!!saved.error && !saved.data}
        errorLabel={t(
          "agentSessions.loadFailed",
          "Could not load the commands.",
        )}
        onRetry={() => void saved.reload()}
        isEmpty={false}
        skeleton={<Skeleton className="h-32 w-full" />}
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (broken.length === 0 && changed.length > 0) void save();
          }}
        >
          {CLIENTS.map((client) => {
            const fallback = defaultResumeTemplate(client, platform);
            const value = draft[client] ?? "";
            const effective = value.trim() === "" ? fallback : value.trim();
            const problem = problemOf(client);
            const preview =
              effective === null
                ? null
                : renderResumeCommand(
                    effective,
                    { sessionId: EXAMPLE_ID, cwd: EXAMPLE_CWD[platform] },
                    platform,
                  );
            return (
              <FormField
                key={client}
                label={
                  <span className="inline-flex items-center gap-2">
                    <AgentClientIcon client={client} />
                    {label(client)}
                  </span>
                }
                error={
                  problem === "resume_template_id"
                    ? t(
                        "agentSessions.missingId",
                        "The command needs {id}, where the session goes.",
                      )
                    : problem === "resume_template_position"
                      ? t(
                          "agentSessions.position",
                          "Write one command whose first word is your own program, followed by plain words, {id} and {cwd}. To enter the folder first, start with cd {cwd} && (on Windows, wrap it in if (Set-Location -LiteralPath {cwd} -PassThru -ErrorAction SilentlyContinue) { ... }).",
                        )
                      : undefined
                }
                helperText={
                  preview === null
                    ? t(
                        "agentSessions.previewId",
                        "Copies the session ID, with no command.",
                      )
                    : t("agentSessions.preview", "Copies: {{command}}", {
                        command: preview,
                      })
                }
              >
                <Input
                  value={value}
                  // NOTE: still while a save runs: the reread after it replaces the draft, and an
                  // edit typed meanwhile would be lost (Codex r1 on #1037).
                  disabled={saving}
                  maxLength={RESUME_TEMPLATE_MAX}
                  placeholder={fallback ?? ""}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  className="font-mono"
                  data-resume-template={client}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      [client]: event.target.value,
                    }))
                  }
                />
              </FormField>
            );
          })}
          <div className="flex justify-end">
            <Button
              type="submit"
              size="sm"
              disabled={saving || changed.length === 0 || broken.length > 0}
            >
              {t("common.save", "Save")}
            </Button>
          </div>
        </form>
      </DataBoundary>
    </Card>
  );
}
