import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { RESUME_TEMPLATE_MAX } from "@/shared/agent-sessions";
import { FILTER_TEXT_MAX_LENGTH } from "@/shared/filter-dsl";
import {
  HANDLE_MAX_LENGTH,
  HANDLE_RE,
  NAME_MAX_LENGTH,
} from "@/shared/handles";
import { MAX_PASSWORD_LENGTH } from "@/shared/password-limits";
import {
  API_KEY_NAME_MAX_LENGTH,
  COMMENT_BODY_MAX_LENGTH,
  DELETION_REASON_MAX_LENGTH,
  EMAIL_MAX_LENGTH,
  LABEL_TITLE_MAX_LENGTH,
  ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH,
  ORGANIZATION_NAME_MAX_LENGTH,
  ORGANIZATION_SEARCH_MAX_LENGTH,
  PASSKEY_NAME_MAX_LENGTH,
  PROJECT_DESCRIPTION_MAX_LENGTH,
  PROJECT_TITLE_MAX_LENGTH,
  RECURRENCE_SPEC_MAX_LENGTH,
  SAVED_VIEW_NAME_MAX_LENGTH,
  STATUS_NAME_MAX_LENGTH,
  SUSPENSION_REASON_MAX_LENGTH,
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
  TWO_FACTOR_CODE_MAX_LENGTH,
  WORKFLOW_NAME_MAX_LENGTH,
} from "@/shared/text-limits";
import { WEBHOOK_URL_MAX_LENGTH } from "@/shared/webhooks";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { BUG_REPORT_LIMITS } = await import(
  "@/api/features/bug-reports/bug-reports.limits"
);
const app = (await import("@/app")).default;
const { listTools } = await import("@/api/features/mcp/mcp.server");
const { MCP_TOOLS } = await import("@/api/features/mcp/mcp.tools");

// NOTE: fazer-ai/projects#379. A text a person types into a form must stop where the API stops: the
// label picker took any length and the API answered 422. Each limit is one constant
// (src/shared/text-limits.ts, src/shared/handles.ts), and this fence ties it to both ends: every
// route body field and MCP tool argument listed must carry exactly that maxLength, and every
// `maxLength={...}` in src/client must name one of these constants, in the files and the number of
// times listed, so a copy of the number, a limit changed on one side only or an input added without
// a row here fails.
const ROOT = `${import.meta.dir}/../..`;

interface Limit {
  value: number;
  // `METHOD /path field`, as app.routes spells the path; `[]` is an array's items.
  rest: string[];
  // `tool field`.
  mcp: string[];
  // file -> how many `maxLength={NAME}` it holds.
  client: Record<string, number>;
  // NOTE: a limit the API applies outside a route schema says where.
  enforcedBy?: string;
}

const LIMITS: Record<string, Limit> = {
  // NOTE: fazer-ai/projects#1033. A resume command template: the body's schema bounds it loosely and the
  // service enforces the limit on the trimmed text, with a 422 the settings screen words.
  RESUME_TEMPLATE_MAX: {
    value: RESUME_TEMPLATE_MAX,
    rest: [],
    mcp: [],
    client: { "src/client/components/agents/ResumeTemplatesCard.tsx": 1 },
    enforcedBy: "updateResumeTemplates in resume-templates.service.ts",
  },
  // NOTE: fazer-ai/projects#654. The report's description: the body's schema and the MCP tool bound it
  // at twice the limit, and the service enforces the limit on the trimmed text.
  "BUG_REPORT_LIMITS.descriptionMax": {
    value: BUG_REPORT_LIMITS.descriptionMax,
    rest: [],
    mcp: [],
    client: { "src/client/components/BugReportPanel.tsx": 1 },
    enforcedBy: "createReport and previewReport in bug-reports.service.ts",
  },
  // NOTE: fazer-ai/projects#632, the password sign-in and the flows that set one.
  MAX_PASSWORD_LENGTH: {
    value: MAX_PASSWORD_LENGTH,
    rest: [
      "POST /api/auth/login password",
      "POST /api/auth/signup password",
      "POST /api/auth/password/reset password",
      // NOTE: fazer-ai/projects#1021, the first administrator by password.
      "POST /api/auth/setup password",
    ],
    mcp: [],
    client: {
      "src/client/pages/ForgotPasswordPage.tsx": 2,
      "src/client/pages/LoginPage.tsx": 1,
      "src/client/pages/SetupPage.tsx": 2,
      "src/client/pages/SignupPage.tsx": 2,
    },
  },
  EMAIL_MAX_LENGTH: {
    value: EMAIL_MAX_LENGTH,
    rest: [
      "POST /api/auth/login email",
      "POST /api/auth/signup/start email",
      "POST /api/auth/signup email",
      "POST /api/auth/password/forgot email",
      "POST /api/auth/password/verify email",
      "POST /api/auth/setup email",
    ],
    mcp: [],
    client: {
      "src/client/pages/ForgotPasswordPage.tsx": 1,
      "src/client/pages/LoginPage.tsx": 1,
      "src/client/pages/SetupPage.tsx": 1,
      "src/client/pages/SignupPage.tsx": 1,
      "src/client/pages/settings/OrganizationInvitesSection.tsx": 1,
    },
  },
  TASK_TITLE_MAX_LENGTH: {
    value: TASK_TITLE_MAX_LENGTH,
    rest: ["POST /api/v1/tasks title", "PATCH /api/v1/tasks/:id title"],
    mcp: ["task_create title", "task_update title"],
    client: {
      "src/client/components/board/InlineNewTask.tsx": 1,
      "src/client/components/tasks/TaskLinks.tsx": 2,
      "src/client/components/tasks/TaskPanelBody.tsx": 1,
    },
  },
  TASK_DESCRIPTION_MAX_LENGTH: {
    value: TASK_DESCRIPTION_MAX_LENGTH,
    rest: [
      "POST /api/v1/tasks description",
      "PATCH /api/v1/tasks/:id description",
    ],
    mcp: ["task_create description", "task_update description"],
    client: { "src/client/components/tasks/TaskPanelBody.tsx": 1 },
  },
  PROJECT_TITLE_MAX_LENGTH: {
    value: PROJECT_TITLE_MAX_LENGTH,
    rest: ["POST /api/v1/projects/ title", "PATCH /api/v1/projects/:id title"],
    mcp: ["project_create title", "project_update title"],
    client: { "src/client/components/projects/ProjectFormModal.tsx": 1 },
  },
  PROJECT_DESCRIPTION_MAX_LENGTH: {
    value: PROJECT_DESCRIPTION_MAX_LENGTH,
    rest: [
      "POST /api/v1/projects/ description",
      "PATCH /api/v1/projects/:id description",
    ],
    mcp: ["project_create description", "project_update description"],
    client: { "src/client/components/projects/ProjectDescriptionModal.tsx": 1 },
  },
  COMMENT_BODY_MAX_LENGTH: {
    value: COMMENT_BODY_MAX_LENGTH,
    rest: [
      "POST /api/v1/tasks/:id/comments body",
      "POST /api/v1/projects/:id/comments body",
      "PATCH /api/v1/comments/:id body",
      "POST /api/v1/tasks/:id/review/request-changes comment",
    ],
    mcp: ["task_comment body", "task_review_request_changes comment"],
    client: {
      "src/client/components/tasks/TaskComments.tsx": 3,
      "src/client/components/tasks/TaskReview.tsx": 1,
    },
  },
  LABEL_TITLE_MAX_LENGTH: {
    value: LABEL_TITLE_MAX_LENGTH,
    rest: ["POST /api/v1/labels/ title", "PATCH /api/v1/labels/:id title"],
    mcp: [
      "task_create labels[]",
      "task_update labels[]",
      "task_update addLabels[]",
      "task_update removeLabels[]",
    ],
    client: { "src/client/components/tasks/TaskPanelBody.tsx": 1 },
  },
  PASSKEY_NAME_MAX_LENGTH: {
    value: PASSKEY_NAME_MAX_LENGTH,
    rest: [
      "POST /api/auth/passkeys/register name",
      "PATCH /api/auth/passkeys/:id name",
    ],
    mcp: [],
    client: { "src/client/pages/settings/SecurityPasskeysSection.tsx": 2 },
  },
  TWO_FACTOR_CODE_MAX_LENGTH: {
    value: TWO_FACTOR_CODE_MAX_LENGTH,
    rest: [
      "POST /api/auth/login/2fa code",
      "POST /api/auth/2fa/disable code",
      "POST /api/auth/2fa/recovery-codes code",
      "POST /api/auth/passkeys/register/options code",
    ],
    mcp: [],
    client: {
      "src/client/components/IdentityProof.tsx": 1,
      "src/client/pages/login/TwoFactorStep.tsx": 1,
      "src/client/pages/settings/SecurityPasskeysSection.tsx": 1,
      "src/client/pages/settings/SecurityTwoFactorSection.tsx": 1,
    },
  },
  SAVED_VIEW_NAME_MAX_LENGTH: {
    value: SAVED_VIEW_NAME_MAX_LENGTH,
    rest: [
      "POST /api/v1/saved-views/ name",
      "PATCH /api/v1/saved-views/:id name",
    ],
    mcp: [],
    client: { "src/client/components/board/SaveViewModal.tsx": 1 },
  },
  API_KEY_NAME_MAX_LENGTH: {
    value: API_KEY_NAME_MAX_LENGTH,
    rest: ["POST /api/v1/agents/:id/api-keys name"],
    mcp: [],
    client: { "src/client/components/api-keys/ApiKeyCreateModal.tsx": 1 },
  },
  RECURRENCE_SPEC_MAX_LENGTH: {
    value: RECURRENCE_SPEC_MAX_LENGTH,
    rest: [
      "PUT /api/v1/tasks/:id/recurrence spec",
      "PUT /api/v1/tasks/:id/recurrence rrule",
      "POST /api/v1/recurrence/preview spec",
      "POST /api/v1/recurrence/preview rrule",
    ],
    mcp: [
      "task_create recurrence",
      "task_recurrence_set spec",
      "task_recurrence_set rrule",
      "task_recurrence_preview spec",
      "task_recurrence_preview rrule",
    ],
    client: { "src/client/components/tasks/TaskRecurrence.tsx": 1 },
  },
  // NOTE: fazer-ai/projects#1345. No maxLength on the editor on purpose: a pasted text cut short would lose
  // rules in silence, so it shows by how much the text is over and does not save.
  ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH: {
    value: ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH,
    rest: [],
    mcp: [],
    client: {},
    enforcedBy: "setAgentInstructions in agent-instructions.service.ts",
  },
  ORGANIZATION_NAME_MAX_LENGTH: {
    value: ORGANIZATION_NAME_MAX_LENGTH,
    rest: [
      "PATCH /api/v1/organization name",
      "POST /api/v1/organizations name",
    ],
    mcp: [],
    client: {
      "src/client/pages/settings/SettingsOrganizationPage.tsx": 1,
      "src/client/components/NewOrganizationFields.tsx": 1,
    },
  },
  DELETION_REASON_MAX_LENGTH: {
    value: DELETION_REASON_MAX_LENGTH,
    rest: ["POST /api/admin/deletions/organizations reason"],
    mcp: [],
    client: { "src/client/components/admin/AdminDeletions.tsx": 1 },
  },
  SUSPENSION_REASON_MAX_LENGTH: {
    value: SUSPENSION_REASON_MAX_LENGTH,
    rest: ["POST /api/admin/organizations/:id/suspension reason"],
    mcp: ["operator_organization_suspend reason"],
    client: { "src/client/components/admin/AdminOrganizations.tsx": 1 },
  },
  ORGANIZATION_SEARCH_MAX_LENGTH: {
    value: ORGANIZATION_SEARCH_MAX_LENGTH,
    rest: [],
    mcp: ["operator_organizations_list search"],
    client: { "src/client/components/admin/AdminOrganizations.tsx": 1 },
    enforcedBy:
      "the query schema of GET /api/admin/organizations (src/api/features/admin/admin.controller.ts), which reads the same constant",
  },
  WEBHOOK_URL_MAX_LENGTH: {
    value: WEBHOOK_URL_MAX_LENGTH,
    rest: ["POST /api/v1/webhooks/ url", "PATCH /api/v1/webhooks/:id url"],
    mcp: ["webhook_create url", "webhook_update url"],
    client: { "src/client/pages/settings/WebhookFormModal.tsx": 1 },
  },
  WORKFLOW_NAME_MAX_LENGTH: {
    value: WORKFLOW_NAME_MAX_LENGTH,
    rest: ["POST /api/v1/workflows name", "PATCH /api/v1/workflows/:id name"],
    mcp: ["workflow_create name", "workflow_update name"],
    client: { "src/client/components/projects/ProjectWorkflowModal.tsx": 1 },
  },
  STATUS_NAME_MAX_LENGTH: {
    value: STATUS_NAME_MAX_LENGTH,
    rest: [
      "PUT /api/v1/statuses/ [].name",
      "PUT /api/v1/workflows/:id/statuses [].name",
    ],
    mcp: ["workflow_update statuses[].name"],
    client: { "src/client/components/projects/ProjectWorkflowModal.tsx": 1 },
  },
  NAME_MAX_LENGTH: {
    value: NAME_MAX_LENGTH,
    rest: [
      "PATCH /api/auth/me name",
      "PATCH /api/v1/me name",
      "POST /api/v1/agents name",
      "PATCH /api/v1/agents/:id name",
    ],
    mcp: [],
    client: {
      "src/client/components/agents/CreateAgentModal.tsx": 1,
      "src/client/components/agents/RenameAgentModal.tsx": 1,
      "src/client/pages/settings/SettingsProfilePage.tsx": 1,
    },
  },
  HANDLE_MAX_LENGTH: {
    value: HANDLE_MAX_LENGTH,
    rest: ["PATCH /api/v1/me handle", "POST /api/v1/agents handle"],
    mcp: [],
    // NOTE: no maxLength on purpose: a handle cut short can be another valid handle, so the
    // profile and the agent form keep what was typed and refuse it inline through HANDLE_RE
    // (their own tests pin `maxLength === -1`). The test below ties HANDLE_RE to this limit.
    client: {},
  },
  FILTER_TEXT_MAX_LENGTH: {
    value: FILTER_TEXT_MAX_LENGTH,
    rest: [],
    mcp: [],
    client: { "src/client/components/board/ToolbarSearch.tsx": 1 },
    enforcedBy:
      "the filter DSL's own validation (src/shared/filter-dsl.ts), which reads the same constant",
  },
};

// NOTE: the two components that hand their caller's limit to the element they draw.
const PASS_THROUGH = new Set([
  "src/client/components/MarkdownEditor.tsx",
  "src/client/components/tasks/PickerPopover.tsx",
]);

type Schema = {
  type?: unknown;
  maxLength?: unknown;
  properties?: Record<string, Schema>;
  items?: Schema;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
};

// NOTE: every string with a maxLength in a schema, by its field path (`a.b`, `list[]`).
function stringLimits(
  schema: unknown,
  path = "",
  out = new Map<string, number>(),
) {
  const node = schema as Schema | undefined;
  if (!node || typeof node !== "object") return out;
  if (node.type === "string" && typeof node.maxLength === "number") {
    out.set(path, node.maxLength);
  }
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    stringLimits(child, path ? `${path}.${key}` : key, out);
  }
  if (node.items) stringLimits(node.items, `${path}[]`, out);
  for (const child of [
    ...(node.anyOf ?? []),
    ...(node.oneOf ?? []),
    ...(node.allOf ?? []),
  ]) {
    stringLimits(child, path, out);
  }
  return out;
}

const restLimits = new Map<string, number>();
for (const route of app.routes) {
  const body = (route.hooks as { body?: unknown } | undefined)?.body;
  for (const [field, max] of stringLimits(body)) {
    restLimits.set(`${route.method} ${route.path} ${field}`, max);
  }
}
const mcpLimits = new Map<string, number>();
for (const tool of listTools(MCP_TOOLS)) {
  for (const [field, max] of stringLimits(tool.inputSchema)) {
    mcpLimits.set(`${tool.name} ${field}`, max);
  }
}

// NOTE: `file:line expression` of each `maxLength={...}` in a client source.
export function maxLengthProps(
  source: string,
): { line: number; expression: string }[] {
  return [...source.matchAll(/\bmaxLength=\{\s*([^}]*?)\s*\}/g)].map(
    (match) => ({
      line: source.slice(0, match.index).split("\n").length,
      expression: match[1] ?? "",
    }),
  );
}

describe("text limits: one constant, read by the API and the form (fazer-ai/projects#379)", () => {
  test("the reader finds the schemas it is meant to read", () => {
    expect(restLimits.size).toBeGreaterThan(50);
    expect(mcpLimits.size).toBeGreaterThan(30);
    expect([
      ...stringLimits({
        type: "object",
        properties: {
          a: { type: "string", maxLength: 3 },
          b: { anyOf: [{ type: "null" }, { type: "string", maxLength: 4 }] },
          c: { type: "array", items: { type: "string", maxLength: 5 } },
        },
      }),
    ]).toEqual([
      ["a", 3],
      ["b", 4],
      ["c[]", 5],
    ]);
  });

  test.each(Object.entries(LIMITS))(
    "%s is the maxLength of every route field and tool argument it names",
    (_name, limit) => {
      const read = (measured: Map<string, number>, sites: string[]): string[] =>
        sites.map((site) => `${site} ${measured.get(site) ?? "missing"}`);
      expect(read(restLimits, limit.rest)).toEqual(
        limit.rest.map((site) => `${site} ${limit.value}`),
      );
      expect(read(mcpLimits, limit.mcp)).toEqual(
        limit.mcp.map((site) => `${site} ${limit.value}`),
      );
      expect(
        limit.rest.length + limit.mcp.length > 0 || !!limit.enforcedBy,
      ).toBe(true);
    },
  );

  test("every maxLength in src/client names one of these constants, where this file lists it", async () => {
    const found: string[] = [];
    const files = [...new Glob("src/client/**/*.tsx").scanSync(ROOT)].sort();
    expect(files).toContain("src/client/components/tasks/PickerPopover.tsx");
    for (const file of files) {
      const source = await Bun.file(`${ROOT}/${file}`).text();
      for (const { line, expression } of maxLengthProps(source)) {
        if (PASS_THROUGH.has(file) && expression === "maxLength") continue;
        found.push(
          expression in LIMITS
            ? `${file} ${expression}`
            : `${file}:${line} ${expression}`,
        );
      }
    }
    const expected = Object.entries(LIMITS).flatMap(([name, limit]) =>
      Object.entries(limit.client).flatMap(([file, times]) =>
        Array.from({ length: times }, () => `${file} ${name}`),
      ),
    );
    expect(found.sort()).toEqual(expected.sort());
  });

  test("the handle forms' inline check, HANDLE_RE, stops at HANDLE_MAX_LENGTH", () => {
    expect(HANDLE_RE.test("a".repeat(HANDLE_MAX_LENGTH))).toBe(true);
    expect(HANDLE_RE.test("a".repeat(HANDLE_MAX_LENGTH + 1))).toBe(false);
  });

  test("the scan reports a number, a local constant and an unlisted file by place", () => {
    expect(
      maxLengthProps(
        [
          "<Input maxLength={100} />",
          "<Input",
          "  maxLength={TITLE_MAX}",
          "/>",
          "<Input maxLength={ LABEL_TITLE_MAX_LENGTH } />",
        ].join("\n"),
      ),
    ).toEqual([
      { line: 1, expression: "100" },
      { line: 3, expression: "TITLE_MAX" },
      { line: 5, expression: "LABEL_TITLE_MAX_LENGTH" },
    ]);
  });
});
