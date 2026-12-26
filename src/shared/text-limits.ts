// NOTE: fazer-ai/projects#379. The most characters the API accepts in each text a person types into
// a form, read by the route's schema, the MCP tool's schema and the input's `maxLength`, so a screen
// never sends what the server refuses: the label picker sent any length, and the 422 named the API
// field (`title`), not what the person typed. tests/shared/text-limits-fence.test.ts ties each one
// to its routes, tools and inputs. A display name and a handle are in src/shared/handles.ts
// (NAME_MAX_LENGTH, HANDLE_MAX_LENGTH), held to the same fence.

export const TASK_TITLE_MAX_LENGTH = 500;
export const TASK_DESCRIPTION_MAX_LENGTH = 50_000;
export const PROJECT_TITLE_MAX_LENGTH = 200;
export const PROJECT_DESCRIPTION_MAX_LENGTH = 50_000;
// NOTE: a comment, and the "what needs to change" of a review, which is posted as one.
export const COMMENT_BODY_MAX_LENGTH = 50_000;
export const LABEL_TITLE_MAX_LENGTH = 100;
export const SAVED_VIEW_NAME_MAX_LENGTH = 100;
export const API_KEY_NAME_MAX_LENGTH = 100;
export const RECURRENCE_SPEC_MAX_LENGTH = 500;
export const WORKFLOW_NAME_MAX_LENGTH = 100;
// NOTE: fazer-ai/projects#649. An organization's name, as Settings → Organization edits it.
export const ORGANIZATION_NAME_MAX_LENGTH = 80;
// NOTE: fazer-ai/projects#1345. The organization's rules for agents. With the product's own instructions
// and the title over them they fit the 4,096 characters Claude Code reads of an MCP server's
// instructions (docs/mcp.md, "The organization's rules"), which a test holds.
export const ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH = 2000;
// NOTE: fazer-ai/projects#887. The instance operator's internal reason for suspending an organization.
export const SUSPENSION_REASON_MAX_LENGTH = 1000;
// NOTE: fazer-ai/projects#887. The Admin page's organization search.
export const ORGANIZATION_SEARCH_MAX_LENGTH = 200;
export const STATUS_NAME_MAX_LENGTH = 100;
// NOTE: RFC 5321's limit on a forward path, the longest address a mail server takes
// (fazer-ai/projects#632: the password sign-in, signup and reset forms).
export const EMAIL_MAX_LENGTH = 254;
// NOTE: fazer-ai/projects#633. A passkey's name, and a second-factor code: 6 digits from the app or a
// 10-character recovery code with an optional separator, so the cap only bounds the body.
export const PASSKEY_NAME_MAX_LENGTH = 100;
export const TWO_FACTOR_CODE_MAX_LENGTH = 32;
// NOTE: fazer-ai/projects#885. The reason an operator writes for a deletion scheduled on an owner's
// behalf (who asked and how).
export const DELETION_REASON_MAX_LENGTH = 500;

// NOTE: the longest `Idempotency-Key` the write wrapper (`src/api/lib/idempotency.ts`) accepts, and how
// long the ledger keeps a key, here so the OpenAPI helpers can name them without importing the ledger.
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

// NOTE: fazer-ai/projects#1366. Set on a 422 the task write itself answered: the key was looked up
// first, no earlier attempt had landed under it, and this one was rolled back. A 422 without it (the
// body's schema, a key reused with another body) says nothing about an earlier attempt.
export const KEY_UNUSED_HEADER = "idempotency-key-unused";
