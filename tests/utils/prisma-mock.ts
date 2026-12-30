import { mock } from "bun:test";
import { stubModule } from "@/tests/utils/stub-module";

export interface MockUserEntity {
  id: bigint;
  email: string | null;
  handle: string;
  kind: "HUMAN" | "AGENT";
  timezone: string;
  deactivatedAt: Date | null;
  passwordHash: string | null;
  emailVerifiedAt: Date | null;
  pendingPasswordHash: string | null;
  passwordUnproven: boolean;
  googleId: string | null;
  googlePictureUrl: string | null;
  photoId: string | null;
  name: string | null;
  role: "USER" | "ADMIN";
  ownerId: bigint | null;
  lastLoginAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export const mockUser: MockUserEntity = {
  id: BigInt(1),
  email: "test@example.com",
  handle: "test",
  kind: "HUMAN",
  timezone: "America/Sao_Paulo",
  deactivatedAt: null,
  passwordHash: "$2b$10$hashedpassword",
  emailVerifiedAt: new Date("2026-01-01"),
  pendingPasswordHash: null,
  passwordUnproven: false,
  googleId: null,
  googlePictureUrl: null,
  photoId: null,
  name: null,
  role: "USER",
  ownerId: null,
  lastLoginAt: null,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
};

// NOTE: Every API key belongs to an agent, and every agent to a human (fazer-ai/projects#80). This
// is `mockUser`'s agent.
export const mockAgent: MockUserEntity = {
  ...mockUser,
  id: BigInt(2),
  email: null,
  handle: "ops-bot",
  kind: "AGENT",
  passwordHash: null,
  ownerId: BigInt(1),
};

export type MockUser = MockUserEntity | null;

export interface MockApiKeyEntity {
  id: bigint;
  userId: bigint;
  createdByUserId: bigint | null;
  name: string;
  tokenHash: string;
  prefix: string;
  scopes: Array<"read" | "write" | "admin">;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export const mockApiKey: MockApiKeyEntity = {
  id: BigInt(10),
  userId: BigInt(2),
  createdByUserId: BigInt(1),
  name: "laptop",
  tokenHash: "0".repeat(64),
  prefix: "fzp_00000000",
  scopes: ["read", "write"],
  expiresAt: null,
  revokedAt: null,
  lastUsedAt: null,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
};

// NOTE: What `verifyApiKeyToken`'s query hands back: the key row, the agent it belongs to, and that
// agent's owner. `agent` and `owner` override the defaults (`mockAgent`, owned by `mockUser`).
export function mockVerifiedKeyRow(
  key: Partial<MockApiKeyEntity> = {},
  agent: Partial<MockUserEntity> = {},
  owner: Partial<{
    id: bigint;
    kind: "HUMAN" | "AGENT";
    role: "USER" | "ADMIN";
    deactivatedAt: Date | null;
    // NOTE: the owner's role in the key's organization (fazer-ai/projects#646), which decides
    // `admin`; left out, the one a single organization keeps in step with `role` (an ADMIN is an
    // admin there), and null for no membership at all.
    orgRole: "owner" | "admin" | "member" | null;
  }> | null = {},
) {
  const row = { ...mockApiKey, ...key };
  const { orgRole, ...ownerFields } = owner ?? {};
  const role =
    orgRole === undefined
      ? ownerFields.role === "ADMIN"
        ? "admin"
        : "member"
      : orgRole;
  return {
    ...row,
    user: {
      ...mockAgent,
      ...agent,
      owner:
        owner === null
          ? null
          : {
              id: mockUser.id,
              kind: "HUMAN" as const,
              role: "USER" as const,
              deactivatedAt: null,
              ...ownerFields,
              organizationMemberships:
                role === null
                  ? []
                  : [{ orgId: (row as { orgId?: bigint }).orgId, role }],
            },
    },
  };
}

export const mockFindFirst = mock<(args?: unknown) => Promise<MockUser>>();
export const mockFindUnique = mock<(args?: unknown) => Promise<MockUser>>();
export const mockFindMany =
  mock<(args?: unknown) => Promise<MockUserEntity[]>>();
export const mockCreate = mock<(args?: unknown) => Promise<MockUserEntity>>();
export const mockUpdate = mock<(args?: unknown) => Promise<MockUserEntity>>();
export const mockUpdateMany =
  mock<(args?: unknown) => Promise<{ count: number }>>();
export const mockCount = mock<(args?: unknown) => Promise<number>>();
// NOTE: the per-account password budget (fazer-ai/projects#1188). Counting nothing by default keeps
// every account under it; its behaviour is covered against a real database in
// integration-tests/password-budget.test.ts.
export const mockPasswordFailureCreate = mock<() => Promise<{ id: bigint }>>();
export const mockPasswordFailureDeleteMany =
  mock<() => Promise<{ count: number }>>();
export const mockPasswordFailureCount = mock<() => Promise<number>>();
export const mockPasswordFailureFindFirst =
  mock<(args?: unknown) => Promise<{ createdAt: Date } | null>>();

export const mockQueryRaw =
  mock<(...args: unknown[]) => Promise<Array<Record<string, number>>>>();
export const mockExecuteRaw = mock<(...args: unknown[]) => Promise<number>>();

// NOTE: `unknown` rather than the entity: the verify query selects a nested
// `user`, and the list query selects a subset, so tests hand back whatever
// shape the query under test asks for.
export const mockApiKeyFindUnique =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockApiKeyFindFirst = mock<(args?: unknown) => Promise<unknown>>();
export const mockApiKeyFindUniqueOrThrow =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockApiKeyFindMany =
  mock<(args?: unknown) => Promise<unknown[]>>();
export const mockApiKeyCreate = mock<(args?: unknown) => Promise<unknown>>();
export const mockApiKeyUpdateMany =
  mock<(args?: unknown) => Promise<{ count: number }>>();
export const mockApiKeyCount = mock<(args?: unknown) => Promise<number>>();
export const mockApiKeyAggregate = mock<(args?: unknown) => Promise<unknown>>();

// NOTE: The activity feed and the idempotency ledger. Both hand back `unknown`, like the API key
// mocks and for the same reason: each query selects a different shape.
export const mockActivityCreate = mock<(args?: unknown) => Promise<unknown>>();
export const mockActivityCreateMany =
  mock<(args?: unknown) => Promise<{ count: number }>>();
export const mockActivityFindMany =
  mock<(args?: unknown) => Promise<unknown[]>>();
export const mockActivityFindFirst =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockIdempotencyCreate =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockIdempotencyFindUnique =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockIdempotencyUpdate =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockIdempotencyUpdateMany =
  mock<(args?: unknown) => Promise<{ count: number }>>();
export const mockIdempotencyDelete =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockIdempotencyDeleteMany =
  mock<(args?: unknown) => Promise<{ count: number }>>();

// NOTE: issue #5, the project tree. `unknown` for the same reason as the ones above.
export const mockProjectFindFirst =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockProjectFindMany =
  mock<(args?: unknown) => Promise<unknown[]>>();
// NOTE: the workflow of a project and of a status (`projectWorkflow`, `statusWorkflow`): one
// workflow, id 1, unless a test says otherwise.
export const mockProjectFindUniqueOrThrow =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskStatusFindUniqueOrThrow =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockProjectCreate = mock<(args?: unknown) => Promise<unknown>>();
export const mockProjectUpdate = mock<(args?: unknown) => Promise<unknown>>();
export const mockProjectAggregate =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockProjectCount = mock<(args?: unknown) => Promise<number>>();
export const mockProjectMemberCreateMany =
  mock<(args?: unknown) => Promise<{ count: number }>>();
export const mockProjectMemberDeleteMany =
  mock<(args?: unknown) => Promise<{ count: number }>>();

// NOTE: The jobs queue (issue #4). Same `unknown` shape as the two blocks above.
export const mockJobFindMany = mock<(args?: unknown) => Promise<unknown[]>>();
export const mockJobFindUnique = mock<(args?: unknown) => Promise<unknown>>();
export const mockJobCount = mock<(args?: unknown) => Promise<number>>();
export const mockJobCreateMany =
  mock<(args?: unknown) => Promise<{ count: number }>>();
export const mockJobUpdate = mock<(args?: unknown) => Promise<unknown>>();
export const mockJobDelete = mock<(args?: unknown) => Promise<unknown>>();

// NOTE: issue #6, tasks, statuses and labels. `unknown` for the same reason as the ones above.
export const mockTaskFindFirst = mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskFindUnique = mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskFindMany = mock<(args?: unknown) => Promise<unknown[]>>();
export const mockTaskCreate = mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskUpdate = mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskUpdateMany =
  mock<(args?: unknown) => Promise<{ count: number }>>();
export const mockTaskCount = mock<(args?: unknown) => Promise<number>>();
export const mockTaskAggregate = mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskGroupBy = mock<(args?: unknown) => Promise<unknown[]>>();
export const mockTaskStatusFindFirst =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskStatusFindUnique =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskStatusFindMany =
  mock<(args?: unknown) => Promise<unknown[]>>();
export const mockTaskStatusDelete =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskStatusCreate =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskStatusUpdate =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockLabelFindUnique = mock<(args?: unknown) => Promise<unknown>>();
export const mockLabelFindFirst = mock<(args?: unknown) => Promise<unknown>>();
export const mockLabelFindMany = mock<(args?: unknown) => Promise<unknown[]>>();
export const mockLabelCreate = mock<(args?: unknown) => Promise<unknown>>();
export const mockLabelDelete = mock<(args?: unknown) => Promise<unknown>>();
export const mockSavedViewFindFirst =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockSavedViewFindUnique =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockSavedViewFindMany =
  mock<(args?: unknown) => Promise<unknown[]>>();
export const mockSavedViewCreate = mock<(args?: unknown) => Promise<unknown>>();
export const mockSavedViewUpdate = mock<(args?: unknown) => Promise<unknown>>();
export const mockSavedViewDelete = mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskAssigneeCreateMany =
  mock<(args?: unknown) => Promise<{ count: number }>>();
export const mockTaskAssigneeDeleteMany =
  mock<(args?: unknown) => Promise<{ count: number }>>();
export const mockTaskLabelCreateMany =
  mock<(args?: unknown) => Promise<{ count: number }>>();
export const mockTaskLabelDeleteMany =
  mock<(args?: unknown) => Promise<{ count: number }>>();
// NOTE: issue #9, recurrence.
export const mockTaskRecurrenceCreate =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskRecurrenceUpdate =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskRecurrenceDelete =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskCompletionFindFirst =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskCompletionFindMany =
  mock<(args?: unknown) => Promise<unknown[]>>();
// NOTE: fazer-ai/projects#644: every path that creates a person writes their membership of
// organization 1; by default the organization has no members yet.
// NOTE: a person's role in an organization (fazer-ai/projects#646), which is where `admin` comes
// from: a member by default, so nothing holds `admin` unless the test says so.
export const mockOrganizationMemberFindUnique =
  mock<(args?: unknown) => Promise<unknown>>();
// NOTE: organization 1 with the slug the migration gives it (fazer-ai/projects#647, S4c: `/auth/me`
// names it).
export const mockOrganizationFindUnique =
  mock<(args?: unknown) => Promise<unknown>>();
// NOTE: no row by default: a person who saved no preference (fazer-ai/projects#1375, `savedLocaleOf`).
export const mockNotificationPreferenceFindUnique =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockOrganizationMemberCount =
  mock<(args?: unknown) => Promise<number>>();
// NOTE: fazer-ai/projects#649: the organizations a person is in (`/auth/me`'s list); none by default.
export const mockOrganizationMemberFindMany =
  mock<(args?: unknown) => Promise<unknown[]>>();
export const mockOrganizationMemberCreate =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockOrganizationMemberUpsert =
  mock<(args?: unknown) => Promise<unknown>>();
// NOTE: fazer-ai/projects#259: every task write looks for the review requests it settles; with
// none open (the default) it writes nothing.
export const mockTaskWaitFindMany =
  mock<(args?: unknown) => Promise<unknown[]>>();
export const mockTaskCompletionCount =
  mock<(args?: unknown) => Promise<number>>();
export const mockTaskCompletionCreate =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskCompletionDelete =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockTaskCompletionDeleteMany =
  mock<(args?: unknown) => Promise<{ count: number }>>();

// NOTE: issue #7, comments, links and subscriptions. `unknown` for the same reason as the ones
// above.
export const mockCommentFindUnique =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockCommentFindMany =
  mock<(args?: unknown) => Promise<unknown[]>>();
export const mockCommentCount = mock<(args?: unknown) => Promise<number>>();
export const mockCommentCreate = mock<(args?: unknown) => Promise<unknown>>();
export const mockCommentUpdate = mock<(args?: unknown) => Promise<unknown>>();
export const mockCommentGroupBy =
  mock<(args?: unknown) => Promise<unknown[]>>();
export const mockAttachmentGroupBy =
  mock<(args?: unknown) => Promise<unknown[]>>();
export const mockTaskCompletionGroupBy =
  mock<(args?: unknown) => Promise<unknown[]>>();
export const mockEntityLinkFindUnique =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockEntityLinkFindUniqueOrThrow =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockEntityLinkFindMany =
  mock<(args?: unknown) => Promise<unknown[]>>();
export const mockEntityLinkDelete =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockEntitySubscriptionFindUnique =
  mock<(args?: unknown) => Promise<unknown>>();
export const mockEntitySubscriptionFindMany =
  mock<(args?: unknown) => Promise<unknown[]>>();
// NOTE: every task write re-plans the reminders of the tasks it touched (fazer-ai/projects#88); a
// task without reminders is the default.
export const mockReminderFindMany =
  mock<(args?: unknown) => Promise<unknown[]>>();

// NOTE: one place to keep the default async return values so declarations
// and `resetPrismaMocks` can't drift out of sync. `mockReset()` clears the
// impl, which would leave the mock returning `undefined` and silently break
// any test that relied on the default.
function applyDefaultPrismaMockImplementations() {
  mockFindFirst.mockImplementation(() => Promise.resolve(null as MockUser));
  mockFindUnique.mockImplementation(() => Promise.resolve(null as MockUser));
  mockFindMany.mockImplementation(() => Promise.resolve([]));
  mockCreate.mockImplementation(() => Promise.resolve(mockUser));
  mockUpdate.mockImplementation(() => Promise.resolve(mockUser));
  mockUpdateMany.mockImplementation(() => Promise.resolve({ count: 1 }));
  mockCount.mockImplementation(() => Promise.resolve(0));
  // NOTE: a task's latest agent session (fazer-ai/projects#1237) is read by every task answer, and
  // a mocked task has none: the `SELECT 1` row would read as a session.
  mockQueryRaw.mockImplementation((sql) =>
    Promise.resolve(
      Array.isArray(sql) && sql.join("").includes('FROM "agent_sessions"')
        ? []
        : [{ 1: 1 }],
    ),
  );
  mockPasswordFailureCreate.mockImplementation(() =>
    Promise.resolve({ id: BigInt(1) }),
  );
  mockPasswordFailureDeleteMany.mockImplementation(() =>
    Promise.resolve({ count: 0 }),
  );
  mockPasswordFailureCount.mockImplementation(() => Promise.resolve(0));
  mockPasswordFailureFindFirst.mockImplementation(() => Promise.resolve(null));
  mockExecuteRaw.mockImplementation(() => Promise.resolve(1));
  mockApiKeyFindUnique.mockImplementation(() => Promise.resolve(null));
  mockApiKeyFindFirst.mockImplementation(() => Promise.resolve(null));
  mockApiKeyFindUniqueOrThrow.mockImplementation(() =>
    Promise.resolve({ prefix: "fzp_mock00000" }),
  );
  mockApiKeyFindMany.mockImplementation(() => Promise.resolve([]));
  mockApiKeyCreate.mockImplementation(() => Promise.resolve(mockApiKey));
  mockApiKeyUpdateMany.mockImplementation(() => Promise.resolve({ count: 1 }));
  mockApiKeyCount.mockImplementation(() => Promise.resolve(0));
  mockApiKeyAggregate.mockImplementation(() =>
    Promise.resolve({ _count: { _all: 0 }, _min: { expiresAt: null } }),
  );
  mockActivityCreate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockActivityCreateMany.mockImplementation(() =>
    Promise.resolve({ count: 0 }),
  );
  mockActivityFindMany.mockImplementation(() => Promise.resolve([]));
  mockActivityFindFirst.mockImplementation(() => Promise.resolve(null));
  mockIdempotencyCreate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockIdempotencyFindUnique.mockImplementation(() => Promise.resolve(null));
  mockIdempotencyUpdate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockIdempotencyUpdateMany.mockImplementation(() =>
    Promise.resolve({ count: 1 }),
  );
  mockIdempotencyDelete.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockIdempotencyDeleteMany.mockImplementation(() =>
    Promise.resolve({ count: 0 }),
  );
  mockProjectFindFirst.mockImplementation(() => Promise.resolve(null));
  mockProjectFindUniqueOrThrow.mockImplementation(() =>
    Promise.resolve({ workflowId: 1n }),
  );
  mockTaskStatusFindUniqueOrThrow.mockImplementation(() =>
    Promise.resolve({ workflowId: 1n }),
  );
  mockProjectFindMany.mockImplementation(() => Promise.resolve([]));
  mockProjectCreate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockProjectUpdate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockProjectAggregate.mockImplementation(() =>
    Promise.resolve({ _max: { sortOrder: null } }),
  );
  mockProjectCount.mockImplementation(() => Promise.resolve(0));
  mockProjectMemberCreateMany.mockImplementation(() =>
    Promise.resolve({ count: 0 }),
  );
  mockProjectMemberDeleteMany.mockImplementation(() =>
    Promise.resolve({ count: 0 }),
  );
  mockJobFindMany.mockImplementation(() => Promise.resolve([]));
  mockJobFindUnique.mockImplementation(() => Promise.resolve(null));
  mockJobCount.mockImplementation(() => Promise.resolve(0));
  mockJobCreateMany.mockImplementation(() => Promise.resolve({ count: 0 }));
  mockJobUpdate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockJobDelete.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockTaskFindFirst.mockImplementation(() => Promise.resolve(null));
  mockTaskFindUnique.mockImplementation(() => Promise.resolve(null));
  mockTaskFindMany.mockImplementation(() => Promise.resolve([]));
  mockTaskCreate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockTaskUpdate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockTaskUpdateMany.mockImplementation(() => Promise.resolve({ count: 0 }));
  mockTaskCount.mockImplementation(() => Promise.resolve(0));
  mockTaskAggregate.mockImplementation(() =>
    Promise.resolve({ _max: { sortOrder: null } }),
  );
  mockTaskGroupBy.mockImplementation(() => Promise.resolve([]));
  mockTaskStatusFindFirst.mockImplementation(() => Promise.resolve(null));
  mockTaskStatusFindUnique.mockImplementation(() => Promise.resolve(null));
  mockTaskStatusFindMany.mockImplementation(() => Promise.resolve([]));
  mockTaskStatusDelete.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockTaskStatusCreate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockTaskStatusUpdate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockLabelFindUnique.mockImplementation(() => Promise.resolve(null));
  mockLabelFindFirst.mockImplementation(() => Promise.resolve(null));
  mockLabelFindMany.mockImplementation(() => Promise.resolve([]));
  mockLabelCreate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockLabelDelete.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockSavedViewFindFirst.mockImplementation(() => Promise.resolve(null));
  mockSavedViewFindUnique.mockImplementation(() => Promise.resolve(null));
  mockSavedViewFindMany.mockImplementation(() => Promise.resolve([]));
  mockSavedViewCreate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockSavedViewUpdate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockSavedViewDelete.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockTaskAssigneeCreateMany.mockImplementation(() =>
    Promise.resolve({ count: 0 }),
  );
  mockTaskAssigneeDeleteMany.mockImplementation(() =>
    Promise.resolve({ count: 0 }),
  );
  mockTaskLabelCreateMany.mockImplementation(() =>
    Promise.resolve({ count: 0 }),
  );
  mockTaskLabelDeleteMany.mockImplementation(() =>
    Promise.resolve({ count: 0 }),
  );
  mockCommentFindUnique.mockImplementation(() => Promise.resolve(null));
  mockCommentFindMany.mockImplementation(() => Promise.resolve([]));
  mockCommentCount.mockImplementation(() => Promise.resolve(0));
  mockCommentCreate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockCommentUpdate.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockCommentGroupBy.mockImplementation(() => Promise.resolve([]));
  mockAttachmentGroupBy.mockImplementation(() => Promise.resolve([]));
  mockTaskCompletionGroupBy.mockImplementation(() => Promise.resolve([]));
  mockEntityLinkFindUnique.mockImplementation(() => Promise.resolve(null));
  mockEntityLinkFindUniqueOrThrow.mockImplementation(() =>
    Promise.resolve({ id: 1n }),
  );
  mockEntityLinkFindMany.mockImplementation(() => Promise.resolve([]));
  mockEntityLinkDelete.mockImplementation(() => Promise.resolve({ id: 1n }));
  mockEntitySubscriptionFindUnique.mockImplementation(() =>
    Promise.resolve(null),
  );
  mockEntitySubscriptionFindMany.mockImplementation(() => Promise.resolve([]));
  mockReminderFindMany.mockImplementation(() => Promise.resolve([]));
  mockTaskRecurrenceCreate.mockImplementation(() =>
    Promise.resolve({ id: 1n }),
  );
  mockTaskRecurrenceUpdate.mockImplementation(() =>
    Promise.resolve({ id: 1n }),
  );
  mockTaskRecurrenceDelete.mockImplementation(() =>
    Promise.resolve({ id: 1n }),
  );
  mockTaskCompletionFindFirst.mockImplementation(() => Promise.resolve(null));
  mockTaskCompletionFindMany.mockImplementation(() => Promise.resolve([]));
  mockTaskWaitFindMany.mockImplementation(() => Promise.resolve([]));
  mockOrganizationMemberCount.mockImplementation(() => Promise.resolve(0));
  mockOrganizationMemberFindMany.mockImplementation(() => Promise.resolve([]));
  mockOrganizationMemberFindUnique.mockImplementation(() =>
    Promise.resolve({ role: "member" }),
  );
  mockNotificationPreferenceFindUnique.mockImplementation(() =>
    Promise.resolve(null),
  );
  mockOrganizationFindUnique.mockImplementation(() =>
    Promise.resolve({ slug: "org" }),
  );
  mockOrganizationMemberCreate.mockImplementation(() =>
    Promise.resolve({ orgId: 1n, userId: 1n, role: "member" }),
  );
  mockOrganizationMemberUpsert.mockImplementation(() =>
    Promise.resolve({ orgId: 1n, userId: 1n, role: "admin" }),
  );
  mockTaskCompletionCount.mockImplementation(() => Promise.resolve(0));
  mockTaskCompletionCreate.mockImplementation(() =>
    Promise.resolve({ id: 1n }),
  );
  mockTaskCompletionDelete.mockImplementation(() =>
    Promise.resolve({ id: 1n }),
  );
  mockTaskCompletionDeleteMany.mockImplementation(() =>
    Promise.resolve({ count: 0 }),
  );
}

applyDefaultPrismaMockImplementations();

// NOTE: Lets the integration harness detect that it was handed the mock
// instead of a real client, which happens when both suites share one process
// (a bare `bun test` instead of `bun run test`). Without it the integration
// suite would assert against canned values and could report green.
export const PRISMA_MOCK_MARKER = "__isPrismaMock" as const;

interface PrismaMockClient {
  [PRISMA_MOCK_MARKER]: true;
  user: {
    findFirst: typeof mockFindFirst;
    findUnique: typeof mockFindUnique;
    findMany: typeof mockFindMany;
    create: typeof mockCreate;
    update: typeof mockUpdate;
    updateMany: typeof mockUpdateMany;
    count: typeof mockCount;
  };
  apiKey: {
    findUnique: typeof mockApiKeyFindUnique;
    findFirst: typeof mockApiKeyFindFirst;
    findUniqueOrThrow: typeof mockApiKeyFindUniqueOrThrow;
    findMany: typeof mockApiKeyFindMany;
    create: typeof mockApiKeyCreate;
    updateMany: typeof mockApiKeyUpdateMany;
    count: typeof mockApiKeyCount;
    aggregate: typeof mockApiKeyAggregate;
  };
  activity: {
    create: typeof mockActivityCreate;
    createMany: typeof mockActivityCreateMany;
    findMany: typeof mockActivityFindMany;
    findFirst: typeof mockActivityFindFirst;
  };
  idempotencyKey: {
    create: typeof mockIdempotencyCreate;
    findUnique: typeof mockIdempotencyFindUnique;
    update: typeof mockIdempotencyUpdate;
    updateMany: typeof mockIdempotencyUpdateMany;
    delete: typeof mockIdempotencyDelete;
    deleteMany: typeof mockIdempotencyDeleteMany;
  };
  project: {
    findFirst: typeof mockProjectFindFirst;
    findUniqueOrThrow: typeof mockProjectFindUniqueOrThrow;
    findMany: typeof mockProjectFindMany;
    create: typeof mockProjectCreate;
    update: typeof mockProjectUpdate;
    aggregate: typeof mockProjectAggregate;
    count: typeof mockProjectCount;
  };
  projectMember: {
    createMany: typeof mockProjectMemberCreateMany;
    deleteMany: typeof mockProjectMemberDeleteMany;
  };
  job: {
    findMany: typeof mockJobFindMany;
    findUnique: typeof mockJobFindUnique;
    count: typeof mockJobCount;
    createMany: typeof mockJobCreateMany;
    update: typeof mockJobUpdate;
    delete: typeof mockJobDelete;
  };
  task: {
    findFirst: typeof mockTaskFindFirst;
    findUnique: typeof mockTaskFindUnique;
    findMany: typeof mockTaskFindMany;
    create: typeof mockTaskCreate;
    update: typeof mockTaskUpdate;
    updateMany: typeof mockTaskUpdateMany;
    count: typeof mockTaskCount;
    aggregate: typeof mockTaskAggregate;
    groupBy: typeof mockTaskGroupBy;
  };
  taskStatus: {
    findFirst: typeof mockTaskStatusFindFirst;
    findUnique: typeof mockTaskStatusFindUnique;
    findUniqueOrThrow: typeof mockTaskStatusFindUniqueOrThrow;
    findMany: typeof mockTaskStatusFindMany;
    delete: typeof mockTaskStatusDelete;
    create: typeof mockTaskStatusCreate;
    update: typeof mockTaskStatusUpdate;
  };
  label: {
    findUnique: typeof mockLabelFindUnique;
    findFirst: typeof mockLabelFindFirst;
    findMany: typeof mockLabelFindMany;
    create: typeof mockLabelCreate;
    delete: typeof mockLabelDelete;
  };
  savedView: {
    findFirst: typeof mockSavedViewFindFirst;
    findUnique: typeof mockSavedViewFindUnique;
    findMany: typeof mockSavedViewFindMany;
    create: typeof mockSavedViewCreate;
    update: typeof mockSavedViewUpdate;
    delete: typeof mockSavedViewDelete;
  };
  taskAssignee: {
    createMany: typeof mockTaskAssigneeCreateMany;
    deleteMany: typeof mockTaskAssigneeDeleteMany;
  };
  taskLabel: {
    createMany: typeof mockTaskLabelCreateMany;
    deleteMany: typeof mockTaskLabelDeleteMany;
  };
  comment: {
    findUnique: typeof mockCommentFindUnique;
    findMany: typeof mockCommentFindMany;
    count: typeof mockCommentCount;
    create: typeof mockCommentCreate;
    update: typeof mockCommentUpdate;
    groupBy: typeof mockCommentGroupBy;
  };
  attachment: {
    groupBy: typeof mockAttachmentGroupBy;
  };
  entityLink: {
    findUnique: typeof mockEntityLinkFindUnique;
    findUniqueOrThrow: typeof mockEntityLinkFindUniqueOrThrow;
    findMany: typeof mockEntityLinkFindMany;
    delete: typeof mockEntityLinkDelete;
  };
  entitySubscription: {
    findUnique: typeof mockEntitySubscriptionFindUnique;
    findMany: typeof mockEntitySubscriptionFindMany;
  };
  reminder: {
    findMany: typeof mockReminderFindMany;
  };
  taskRecurrence: {
    create: typeof mockTaskRecurrenceCreate;
    update: typeof mockTaskRecurrenceUpdate;
    delete: typeof mockTaskRecurrenceDelete;
  };
  organization: {
    findUnique: typeof mockOrganizationFindUnique;
  };
  notificationPreference: {
    findUnique: typeof mockNotificationPreferenceFindUnique;
  };
  organizationMember: {
    findUnique: typeof mockOrganizationMemberFindUnique;
    findMany: typeof mockOrganizationMemberFindMany;
    count: typeof mockOrganizationMemberCount;
    create: typeof mockOrganizationMemberCreate;
    upsert: typeof mockOrganizationMemberUpsert;
  };
  taskWait: {
    findMany: typeof mockTaskWaitFindMany;
  };
  taskCompletion: {
    findFirst: typeof mockTaskCompletionFindFirst;
    findMany: typeof mockTaskCompletionFindMany;
    count: typeof mockTaskCompletionCount;
    create: typeof mockTaskCompletionCreate;
    delete: typeof mockTaskCompletionDelete;
    deleteMany: typeof mockTaskCompletionDeleteMany;
    groupBy: typeof mockTaskCompletionGroupBy;
  };
  passwordFailure: {
    create: typeof mockPasswordFailureCreate;
    deleteMany: typeof mockPasswordFailureDeleteMany;
    count: typeof mockPasswordFailureCount;
    findFirst: typeof mockPasswordFailureFindFirst;
  };
  $queryRaw: typeof mockQueryRaw;
  $executeRaw: typeof mockExecuteRaw;
  $transaction: <T>(fn: (tx: PrismaMockClient) => Promise<T>) => Promise<T>;
}

export const prismaMock: PrismaMockClient = {
  [PRISMA_MOCK_MARKER]: true,
  user: {
    findFirst: mockFindFirst,
    findUnique: mockFindUnique,
    findMany: mockFindMany,
    create: mockCreate,
    update: mockUpdate,
    updateMany: mockUpdateMany,
    count: mockCount,
  },
  apiKey: {
    findUnique: mockApiKeyFindUnique,
    findFirst: mockApiKeyFindFirst,
    findUniqueOrThrow: mockApiKeyFindUniqueOrThrow,
    findMany: mockApiKeyFindMany,
    create: mockApiKeyCreate,
    updateMany: mockApiKeyUpdateMany,
    count: mockApiKeyCount,
    aggregate: mockApiKeyAggregate,
  },
  activity: {
    create: mockActivityCreate,
    createMany: mockActivityCreateMany,
    findMany: mockActivityFindMany,
    findFirst: mockActivityFindFirst,
  },
  idempotencyKey: {
    create: mockIdempotencyCreate,
    findUnique: mockIdempotencyFindUnique,
    update: mockIdempotencyUpdate,
    updateMany: mockIdempotencyUpdateMany,
    delete: mockIdempotencyDelete,
    deleteMany: mockIdempotencyDeleteMany,
  },
  project: {
    findFirst: mockProjectFindFirst,
    findUniqueOrThrow: mockProjectFindUniqueOrThrow,
    findMany: mockProjectFindMany,
    create: mockProjectCreate,
    update: mockProjectUpdate,
    aggregate: mockProjectAggregate,
    count: mockProjectCount,
  },
  projectMember: {
    createMany: mockProjectMemberCreateMany,
    deleteMany: mockProjectMemberDeleteMany,
  },
  job: {
    findMany: mockJobFindMany,
    findUnique: mockJobFindUnique,
    count: mockJobCount,
    createMany: mockJobCreateMany,
    update: mockJobUpdate,
    delete: mockJobDelete,
  },
  task: {
    findFirst: mockTaskFindFirst,
    findUnique: mockTaskFindUnique,
    findMany: mockTaskFindMany,
    create: mockTaskCreate,
    update: mockTaskUpdate,
    updateMany: mockTaskUpdateMany,
    count: mockTaskCount,
    aggregate: mockTaskAggregate,
    groupBy: mockTaskGroupBy,
  },
  taskStatus: {
    findFirst: mockTaskStatusFindFirst,
    findUnique: mockTaskStatusFindUnique,
    findUniqueOrThrow: mockTaskStatusFindUniqueOrThrow,
    findMany: mockTaskStatusFindMany,
    delete: mockTaskStatusDelete,
    create: mockTaskStatusCreate,
    update: mockTaskStatusUpdate,
  },
  label: {
    findUnique: mockLabelFindUnique,
    findFirst: mockLabelFindFirst,
    findMany: mockLabelFindMany,
    create: mockLabelCreate,
    delete: mockLabelDelete,
  },
  savedView: {
    findFirst: mockSavedViewFindFirst,
    findUnique: mockSavedViewFindUnique,
    findMany: mockSavedViewFindMany,
    create: mockSavedViewCreate,
    update: mockSavedViewUpdate,
    delete: mockSavedViewDelete,
  },
  taskAssignee: {
    createMany: mockTaskAssigneeCreateMany,
    deleteMany: mockTaskAssigneeDeleteMany,
  },
  taskLabel: {
    createMany: mockTaskLabelCreateMany,
    deleteMany: mockTaskLabelDeleteMany,
  },
  comment: {
    findUnique: mockCommentFindUnique,
    findMany: mockCommentFindMany,
    count: mockCommentCount,
    create: mockCommentCreate,
    update: mockCommentUpdate,
    groupBy: mockCommentGroupBy,
  },
  attachment: {
    groupBy: mockAttachmentGroupBy,
  },
  entityLink: {
    findUnique: mockEntityLinkFindUnique,
    findUniqueOrThrow: mockEntityLinkFindUniqueOrThrow,
    findMany: mockEntityLinkFindMany,
    delete: mockEntityLinkDelete,
  },
  entitySubscription: {
    findUnique: mockEntitySubscriptionFindUnique,
    findMany: mockEntitySubscriptionFindMany,
  },
  reminder: {
    findMany: mockReminderFindMany,
  },
  taskRecurrence: {
    create: mockTaskRecurrenceCreate,
    update: mockTaskRecurrenceUpdate,
    delete: mockTaskRecurrenceDelete,
  },
  organization: {
    findUnique: mockOrganizationFindUnique,
  },
  notificationPreference: {
    findUnique: mockNotificationPreferenceFindUnique,
  },
  organizationMember: {
    findUnique: mockOrganizationMemberFindUnique,
    findMany: mockOrganizationMemberFindMany,
    count: mockOrganizationMemberCount,
    create: mockOrganizationMemberCreate,
    upsert: mockOrganizationMemberUpsert,
  },
  taskWait: {
    findMany: mockTaskWaitFindMany,
  },
  taskCompletion: {
    findFirst: mockTaskCompletionFindFirst,
    findMany: mockTaskCompletionFindMany,
    count: mockTaskCompletionCount,
    create: mockTaskCompletionCreate,
    delete: mockTaskCompletionDelete,
    deleteMany: mockTaskCompletionDeleteMany,
    groupBy: mockTaskCompletionGroupBy,
  },
  passwordFailure: {
    create: mockPasswordFailureCreate,
    deleteMany: mockPasswordFailureDeleteMany,
    count: mockPasswordFailureCount,
    findFirst: mockPasswordFailureFindFirst,
  },
  $queryRaw: mockQueryRaw,
  $executeRaw: mockExecuteRaw,
  // NOTE: Interactive-transaction form only: invoke the callback with the same
  // mock client so `tx.user.*` / `tx.$executeRaw` route to the shared mocks.
  $transaction: (fn) => fn(prismaMock),
};

export async function setupPrismaMock(): Promise<void> {
  await stubModule("@/api/lib/prisma", {
    default: prismaMock,
  });
  // NOTE: fazer-ai/projects#648. The system client (row-level security bypassed) answers from the
  // same mock: a unit test asserts what a service reads and writes, not which of the two clients
  // carries it, which the integration suite proves against a real database.
  await stubModule("@/api/lib/system-prisma", {
    default: prismaMock,
  });
}

export function resetPrismaMocks() {
  mockFindFirst.mockReset();
  mockFindUnique.mockReset();
  mockFindMany.mockReset();
  mockCreate.mockReset();
  mockUpdate.mockReset();
  mockUpdateMany.mockReset();
  mockCount.mockReset();
  mockQueryRaw.mockReset();
  mockPasswordFailureCreate.mockReset();
  mockPasswordFailureDeleteMany.mockReset();
  mockPasswordFailureCount.mockReset();
  mockPasswordFailureFindFirst.mockReset();
  mockExecuteRaw.mockReset();
  mockApiKeyFindUnique.mockReset();
  mockApiKeyFindFirst.mockReset();
  mockApiKeyFindUniqueOrThrow.mockReset();
  mockApiKeyFindMany.mockReset();
  mockApiKeyCreate.mockReset();
  mockApiKeyUpdateMany.mockReset();
  mockApiKeyCount.mockReset();
  mockApiKeyAggregate.mockReset();
  mockActivityCreate.mockReset();
  mockActivityCreateMany.mockReset();
  mockActivityFindMany.mockReset();
  mockActivityFindFirst.mockReset();
  mockIdempotencyCreate.mockReset();
  mockIdempotencyFindUnique.mockReset();
  mockIdempotencyUpdate.mockReset();
  mockIdempotencyUpdateMany.mockReset();
  mockIdempotencyDelete.mockReset();
  mockIdempotencyDeleteMany.mockReset();
  mockProjectFindFirst.mockReset();
  mockProjectFindUniqueOrThrow.mockReset();
  mockTaskStatusFindUniqueOrThrow.mockReset();
  mockProjectFindMany.mockReset();
  mockProjectCreate.mockReset();
  mockProjectUpdate.mockReset();
  mockProjectAggregate.mockReset();
  mockProjectCount.mockReset();
  mockProjectMemberCreateMany.mockReset();
  mockProjectMemberDeleteMany.mockReset();
  mockJobFindMany.mockReset();
  mockJobFindUnique.mockReset();
  mockJobCount.mockReset();
  mockJobCreateMany.mockReset();
  mockJobUpdate.mockReset();
  mockJobDelete.mockReset();
  mockTaskFindFirst.mockReset();
  mockTaskFindUnique.mockReset();
  mockTaskFindMany.mockReset();
  mockTaskCreate.mockReset();
  mockTaskUpdate.mockReset();
  mockTaskUpdateMany.mockReset();
  mockTaskCount.mockReset();
  mockTaskAggregate.mockReset();
  mockTaskGroupBy.mockReset();
  mockTaskStatusFindFirst.mockReset();
  mockTaskStatusFindUnique.mockReset();
  mockTaskStatusFindMany.mockReset();
  mockTaskStatusDelete.mockReset();
  mockTaskStatusCreate.mockReset();
  mockTaskStatusUpdate.mockReset();
  mockLabelFindUnique.mockReset();
  mockLabelFindFirst.mockReset();
  mockLabelFindMany.mockReset();
  mockLabelCreate.mockReset();
  mockLabelDelete.mockReset();
  mockSavedViewFindFirst.mockReset();
  mockSavedViewFindUnique.mockReset();
  mockSavedViewFindMany.mockReset();
  mockSavedViewCreate.mockReset();
  mockSavedViewUpdate.mockReset();
  mockSavedViewDelete.mockReset();
  mockTaskAssigneeCreateMany.mockReset();
  mockTaskAssigneeDeleteMany.mockReset();
  mockTaskLabelCreateMany.mockReset();
  mockTaskLabelDeleteMany.mockReset();
  mockCommentFindUnique.mockReset();
  mockCommentFindMany.mockReset();
  mockCommentCount.mockReset();
  mockCommentCreate.mockReset();
  mockCommentUpdate.mockReset();
  mockCommentGroupBy.mockReset();
  mockAttachmentGroupBy.mockReset();
  mockTaskCompletionGroupBy.mockReset();
  mockEntityLinkFindUnique.mockReset();
  mockEntityLinkFindUniqueOrThrow.mockReset();
  mockEntityLinkFindMany.mockReset();
  mockEntityLinkDelete.mockReset();
  mockEntitySubscriptionFindUnique.mockReset();
  mockEntitySubscriptionFindMany.mockReset();
  mockReminderFindMany.mockReset();
  mockTaskRecurrenceCreate.mockReset();
  mockTaskRecurrenceUpdate.mockReset();
  mockTaskRecurrenceDelete.mockReset();
  mockTaskCompletionFindFirst.mockReset();
  mockTaskCompletionFindMany.mockReset();
  mockTaskWaitFindMany.mockReset();
  mockOrganizationMemberCount.mockReset();
  mockOrganizationMemberFindMany.mockReset();
  mockOrganizationMemberFindUnique.mockReset();
  mockNotificationPreferenceFindUnique.mockReset();
  mockOrganizationFindUnique.mockReset();
  mockOrganizationMemberCreate.mockReset();
  mockOrganizationMemberUpsert.mockReset();
  mockTaskCompletionCount.mockReset();
  mockTaskCompletionCreate.mockReset();
  mockTaskCompletionDelete.mockReset();
  mockTaskCompletionDeleteMany.mockReset();
  applyDefaultPrismaMockImplementations();
}
