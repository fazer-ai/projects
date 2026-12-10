// NOTE: fazer-ai/projects#957 (docs/pagination.md). The page sizes of the tables paged by number, shared
// by the routes (the default `pageSize` and its ceiling) and the pages that ask for them.
export const PAGE_SIZE_MAX = 100;
export const ORGANIZATIONS_PAGE_SIZE = 20;
export const ADMIN_USERS_PAGE_SIZE = 20;
export const DELETIONS_PAGE_SIZE = 20;
// NOTE: 50 is what the export list answered before it paged, kept as the REST and MCP default. The
// settings page asks for 20 a page, like the Admin tables.
export const EXPORTS_PAGE_SIZE = 50;
export const EXPORTS_SCREEN_PAGE_SIZE = 20;
// NOTE: fazer-ai/projects#985. The Admin's agents and keys and its MCP clients answered every row before
// they paged: with no `pageSize` the routes answer the ceiling, the closest to that. The Admin page
// asks for 20 a page, like its other tables, and fits the screen from there.
export const ADMIN_AGENTS_PAGE_SIZE = PAGE_SIZE_MAX;
export const ADMIN_AGENTS_SCREEN_PAGE_SIZE = 20;
export const MCP_CLIENTS_PAGE_SIZE = PAGE_SIZE_MAX;
export const MCP_CLIENTS_SCREEN_PAGE_SIZE = 20;
// NOTE: fazer-ai/projects#985. The live MCP tokens answered every row up to 500 before they paged, so
// with no `pageSize` they answer the ceiling, the closest to that.
export const MCP_TOKENS_PAGE_SIZE = PAGE_SIZE_MAX;
// NOTE: fazer-ai/projects#654. The operator's inbox of reported problems, every organization's.
export const ADMIN_BUG_REPORTS_PAGE_SIZE = 20;
