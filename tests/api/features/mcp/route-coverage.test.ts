import { describe, expect, test } from "bun:test";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

// NOTE: `POST /api/auth/google` is registered only with GOOGLE_CLIENT_ID (fazer-ai/projects#63), and the
// table describes the enabled mode, as `scripts/build-openapi.ts` does. Set before `@/app` loads config.
process.env.GOOGLE_CLIENT_ID ??= "route-coverage.apps.googleusercontent.com";

await setupPrismaMock();

const app = (await import("@/app")).default;
const { MCP_TOOLS } = await import("@/api/features/mcp/mcp.tools");
const { ROUTE_COVERAGE } = await import("@/api/features/mcp/route-coverage");

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "WS"]);

// NOTE: Every route the app mounts under `/api/`, read from the router itself, so a controller nobody
// lists here cannot hide. `/api/docs` is the dev-only OpenAPI page and `/api/*` the JSON 404 guard.
function declaredRoutes(): string[] {
  return (
    app as unknown as { routes: { method: string; path: string }[] }
  ).routes
    .filter((r) => METHODS.has(r.method) && r.path.startsWith("/api/"))
    .filter((r) => !r.path.startsWith("/api/docs") && r.path !== "/api/*")
    .map((r) => `${r.method} ${r.path}`);
}

const routes = declaredRoutes();
const tools = new Set(MCP_TOOLS.map((tool) => tool.name));

// NOTE: A tool no route maps to is either a capability REST lacks or a stale name. The ones that are
// the former are listed here with the reason.
const WITHOUT_ROUTE: Record<string, string> = {
  attachment_upload:
    "the server writes the bytes itself, for an agent without a shell",
  // NOTE: fazer-ai/projects#1033: written only by an agent, about its own session.
  agent_session_touch:
    "called by an agent client's hook after a tool call; only MCP sees the calls it records",
  agent_session_context:
    "called by an agent client's hook after a compaction, answering in the hook's own format",
  agent_session_news:
    "called by an agent client's hook on each message and after a tool call, answering in the hook's own format",
  agent_session_link:
    "an agent declaring its own session, which only an agent has",
  // NOTE: fazer-ai/projects#1034: the same steps are the connect card of Settings → Agents,
  // drawn on the page from the shared commands rather than read from a route.
  agent_setup:
    "the steps an agent relays to set up its own client; the page draws the same from src/shared",
};

// NOTE: What every failing entry is told to do. A route without its tool is not an answer: an entry
// that only postponed the tool (a `gap`) is refused, and so is a `none` whose reason puts the tool off.
const FIX = `give it a \`tool\` (write the MCP tool in the same change, docs/mcp.md) or a \`none\` whose reason says why this route does not belong on MCP, never "not yet", "TODO" or "later"`;

// NOTE: fullstack#701 and fullstack#861. A barrier on every reason (each `none` and each tool of
// WITHOUT_ROUTE): a reason that only postpones the tool. Never a lone word, because a reason of nature
// may say "not yet seen" or "a pending request". It refuses four shapes: a `why` that opens with a placeholder ("TODO", "not yet", "ainda não"); one
// that states the route is not implemented, wherever it says so (fullstack#701: "Not implemented yet" under
// `browser` passed); one where the tool or the route is what "will be added" or "will be written"
// (fullstack#861: "what will be written to the clipboard" is a reason); and one where a postponing word or a
// plan stands next to the tool, within four words and in the same clause ("no MCP tool for this
// route yet", "the tool comes later", "the tool is scheduled for a future update"). A plan is a phrase
// ("is planned", "a future version"), never the bare word: "a planned maintenance banner" or "future
// push notifications" is no plan for the tool.
const PLACEHOLDER =
  /^\W*(?:todo|tbd|fixme|wip|later|not yet|for now|ainda n[aã]o|depois|por enquanto)\b/i;
const NOT_IMPLEMENTED =
  /\b(?:not (?:yet )?implemented|unimplemented|to be implemented|n[aã]o (?:est[aá] )?implementad[ao]|a implementar)/iu;
const TOOL = String.raw`\b(?:tools?|ferramentas?)\b`;
// NOTE: "path" is what a route path reads as once `clauses` has collapsed it.
const SUBJECT = String.raw`\b(?:tools?|ferramentas?|routes?|rotas?|endpoints?|path)\b`;
const WILL_BE_DONE = String.raw`\b(?:will be (?:implemented|added|written|built|created)|ser[aá] (?:implementad|adicionad|criad|escrit|feit)\p{L}*)`;
const WAITING = [
  String.raw`\byet\b`,
  String.raw`\blater\b`,
  String.raw`\bfor now\b`,
  "ainda n[aã]o",
  "por enquanto",
  String.raw`\bdepois\b`,
].join("|");
const PLANNED = [
  String.raw`\b(?:is|are|será|está|fica) (?:planned|scheduled|previst\p{L}*|planejad\p{L}*)`,
  String.raw`\b(?:planned|scheduled) for\b`,
  String.raw`\b(?:on the|no) roadmap\b`,
  String.raw`\bin (?:the |a )?future\b`,
  String.raw`\b(?:no|para o) futuro\b`,
  String.raw`\bfuturamente\b`,
  String.raw`\bfuture (?:release|version|update|change|pull request|pr|issue)s?\b`,
  String.raw`\b(?:vers[aã]o|vers[oõ]es|atualiza[cç][aã]o|atualiza[cç][oõ]es|entrega|release) futuras?\b`,
].join("|");
// NOTE: up to four words between the tool and the putting off, inside one clause: a clause ends at `;`,
// `!`, `?`, a parenthesis, a dash, or a full stop or colon followed by a space. A route path is one
// word, so the colon of its parameter (`/:id`) ends nothing, and the mark right after it still ends
// the clause. A plan or a "will be added" also never reaches across what the tool cannot or must not
// do, nor into a relative clause: in "a tool cannot know what will be written to the clipboard" or "a
// tool cannot show notifications scheduled for this browser", the plan is not the tool's.
const BOUNDARY = String.raw`;!?()\u2013\u2014`;
const gap = (stop?: string) =>
  String.raw`(?:[^\p{L}\p{N}${BOUNDARY}]+${stop ? String.raw`(?!(?:${stop})\b)` : ""}[\p{L}\p{N}_'-]+){0,4}[^\p{L}\p{N}${BOUNDARY}]+`;
const ANY = gap();
const OWN = gap(
  "cannot|can't|can not|must not|mustn't|should not|shouldn't|which|what|whose|who|que|cujos?|cujas?|n[aã]o",
);
const TOOL_PUT_OFF = new RegExp(
  [
    `${TOOL}${ANY}(?:${WAITING})`,
    `(?:${WAITING})${ANY}${TOOL}`,
    `${TOOL}${OWN}(?:${PLANNED})`,
    `(?:${PLANNED})${OWN}${TOOL}`,
    `${SUBJECT}${OWN}${WILL_BE_DONE}`,
    `${WILL_BE_DONE}${OWN}${SUBJECT}`,
    String.raw`(?:^|;)\W*${WILL_BE_DONE}`,
  ].join("|"),
  "iu",
);
// NOTE: a plan denied is a reason, with the negation before the tool ("no MCP tool is planned
// because...") or in the predicate ("an MCP tool for /api/reports is not planned because...", "a
// ferramenta MCP não está planejada"). It is read, with the rest of its clause, as the bare word "tool" before the putting off is
// looked for, so "an MCP tool is not planned yet" and "a ferramenta MCP ainda não está planejada"
// still put it off.
const PLAN = String.raw`(?:planned|scheduled|previst\p{L}*|planejad\p{L}*)`;
// NOTE: the denial takes the rest of its clause with it ("is not scheduled for a future release
// because..."), up to a waiting word that still puts the tool off.
const DENIED_REST = String.raw`(?:(?!\b(?:yet|later|for now|ainda|por enquanto|depois)\b)[^;!?()\u2013\u2014])*`;
const DENIED_PLAN = new RegExp(
  [
    String.raw`\b(?:no|nenhuma?)\s+(?:[\p{L}\p{N}]+\s+){0,2}(?:tools?|ferramentas?)\s+(?:is|are|será|está)\s+${PLAN}`,
    String.raw`\b(?:tools?|ferramentas?)(?:\s+(?!(?:yet|still|ainda)\b)[\p{L}\p{N}_'-]+){0,4}?\s+(?:is not|isn't|are not|aren't|n[aã]o (?:est[aá]|ser[aá]|[eé]))\s+${PLAN}`,
  ]
    .map((denial) => `(?:${denial})${DENIED_REST}`)
    .join("|"),
  "giu",
);
const clauses = (why: string) =>
  why
    .replace(/[.:](?=\s|$)/g, ";")
    .replace(
      /(?:[^\s;()!?\u2013\u2014]|[!?](?=\S))*\/(?:[^\s;()!?\u2013\u2014]|[!?](?=\S))*/g,
      "path",
    )
    .replace(DENIED_PLAN, "tool ");

function postponesTheTool(why: string): boolean {
  return (
    PLACEHOLDER.test(why) ||
    NOT_IMPLEMENTED.test(why) ||
    TOOL_PUT_OFF.test(clauses(why))
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isReason(why: unknown): boolean {
  return (
    typeof why === "string" && why.trim().length >= 8 && !postponesTheTool(why)
  );
}

describe("MCP route coverage", () => {
  test("the route table is the real one", () => {
    expect(routes.length).toBeGreaterThan(100);
    expect(routes).toContain("POST /api/v1/tasks");
    expect(routes).toContain("POST /api/auth/google");
    expect(new Set(routes).size).toBe(routes.length);
  });

  test("every route has an answer: a tool or a reason", () => {
    // NOTE: A new route lands here. Give it a `tool` or a `none` with the reason in
    // `src/api/features/mcp/route-coverage.ts`.
    expect(
      routes
        .filter((route) => !(route in ROUTE_COVERAGE))
        .map((route) => `${route}: ${FIX}`),
    ).toEqual([]);
  });

  test("no entry names a route that no longer exists", () => {
    const declared = new Set(routes);
    expect(
      Object.keys(ROUTE_COVERAGE).filter((route) => !declared.has(route)),
    ).toEqual([]);
  });

  test("every tool named is one the server registers", () => {
    const unknown = Object.entries(ROUTE_COVERAGE).flatMap(([route, c]) =>
      "tool" in c && !tools.has(c.tool) ? [`${route} -> ${c.tool}`] : [],
    );
    expect(unknown).toEqual([]);
  });

  test("every entry is one tool or one reason, never a gap", () => {
    const malformed = Object.entries(
      ROUTE_COVERAGE as Record<string, unknown>,
    ).flatMap(([route, c]) => {
      const keys = isObject(c) ? Object.keys(c) : [];
      const ok =
        isObject(c) &&
        keys.length === 1 &&
        ((keys[0] === "tool" && typeof c.tool === "string") ||
          (keys[0] === "none" && isReason(c.none)));
      return ok ? [] : [`${route} -> ${JSON.stringify(c)}: ${FIX}`];
    });
    expect(malformed).toEqual([]);
  });

  test("every tool without a route says why, and the reason does not put a route off", () => {
    expect(
      Object.entries(WITHOUT_ROUTE).flatMap(([tool, why]) =>
        isReason(why) ? [] : [`${tool}: ${why}`],
      ),
    ).toEqual([]);
  });

  // NOTE: fullstack#701 and fullstack#861. What the barrier refuses and what it lets through, each read
  // as the reason of a `none`.
  test("a reason that puts the tool off is refused, a reason of nature is not", () => {
    const refused = [
      "Not implemented yet",
      "Not implemented",
      "Marks replies as seen. The MCP tool is not implemented yet.",
      "Ainda não há ferramenta para esta rota.",
      "no MCP tool for this route yet",
      "the tool comes later",
      "the tool for this route is planned for the future",
      "por enquanto sem ferramenta MCP",
      "TODO: write the tool",
      "não implementado no MCP",
      "Esta rota ainda não tem ferramenta MCP",
      "The MCP tool for /api/v1/bug-reports/:id is planned for the future",
      "A ferramenta desta rota está prevista",
      "No tool for 2026:Q1 yet",
      "A ferramenta será implementada futuramente.",
      "A ferramenta fica para o futuro.",
      "A ferramenta vem futuramente",
      "The tool will be added in a later change",
      "No MCP tool is planned yet",
      "A ferramenta fica para uma versão futura.",
      "The tool is scheduled for a future update.",
      "An MCP tool will be added for this route.",
      "This route will be added in the next release.",
      "A rota será implementada na próxima versão.",
      "An MCP tool is not yet planned for this route.",
      "An MCP tool is not planned yet.",
      "A ferramenta MCP ainda não está planejada.",
      "No MCP tool for /api/reports yet.",
      "Tool scheduled for Q3",
      "Na próxima versão será adicionada uma ferramenta MCP",
      "In the future an MCP tool takes this over",
      "A tool must wait for a future release.",
      "The MCP tool for that route is planned.",
      "Na próxima versão será implementada a rota /api/reports.",
      "No MCP tool for /api/reports?status=open yet.",
      "An MCP tool for /api/reports is not scheduled for a future release yet.",
      "Will be added later.",
      "GET /api/reports will be added in the next release.",
      "Será adicionada uma ferramenta MCP na próxima versão.",
      "An MCP tool for /api/reports will be written next month.",
      "The tool ships with a future update",
    ];
    const kept = [
      "Marks replies the person has not yet seen; a tool must not clear that marker",
      "Marks replies the person has not yet seen.",
      "A tool cannot tell which replies the person has not yet seen in the browser.",
      "A tool cannot know which notifications the browser will display later.",
      "Only the browser can update the badge shown on this device.",
      "A tool reads the same marker per report; the badge's future look is the page's to decide",
      "A tool cannot display a planned maintenance banner in the browser",
      "Marks replies not yet seen on /api/reports; a tool must not clear that marker.",
      "No MCP tool is planned because only a browser can receive push notifications.",
      "An MCP tool is not planned for this route because only a browser can receive push notifications.",
      "A ferramenta MCP não está planejada.",
      "Only the browser knows what will be written to the clipboard.",
      "A tool cannot know what will be written to the clipboard.",
      "A tool cannot access files that will be created by the browser.",
      "A tool cannot show notifications scheduled for this browser.",
      "An MCP tool for /api/reports is not scheduled for development because this is browser-only.",
      "An MCP tool for /api/reports is not scheduled for a future release because only browsers subscribe.",
      "A tool cannot receive future push notifications on behalf of the browser.",
      "A ferramenta não deve marcar notificações futuras como lidas.",
      "Marks replies not yet seen on /api/reports\u2014 a tool must not clear that marker.",
      "Marks replies not yet seen on /api/reports! A tool must not clear that marker.",
      "A tool reads the marker: what the person has not yet seen stays theirs",
      ...Object.values(ROUTE_COVERAGE).flatMap((c) =>
        "none" in c ? [c.none] : [],
      ),
      ...Object.values(WITHOUT_ROUTE),
    ];
    expect(refused.filter(isReason)).toEqual([]);
    expect(kept.filter((why) => !isReason(why))).toEqual([]);
  });

  test("every tool answers at least one route, or says why it has none", () => {
    // NOTE: The other direction, against WITHOUT_ROUTE above.
    const mapped = new Set(
      Object.values(ROUTE_COVERAGE).flatMap((c) =>
        "tool" in c ? [c.tool] : [],
      ),
    );
    expect(
      [...tools].filter(
        (name) => !mapped.has(name) && !(name in WITHOUT_ROUTE),
      ),
    ).toEqual([]);
  });
});
