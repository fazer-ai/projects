import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import { toolData } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  defaultAgentOf,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { pinClock, releaseClock, viewOk } from "./helpers/search";
import {
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#366. `meta.resolved` writes every instant with the offset of `tz`
// (docs/api.md), on every route that answers it, REST and MCP alike: the same expression in the
// same zone is the same string everywhere, not the same instant spelled in UTC on one route.
// 22:00 of Wednesday 2026-09-23 in São Paulo.
const NOW = "2026-09-23T22:00:00-03:00";

type Resolved = Record<string, string>;
interface WithMeta {
  meta: { resolved: Resolved; tz: string };
}

const FILTER = {
  or: [
    { field: "dueAt", op: "lt", value: "today" },
    { field: "dueAt", op: "lt", value: "tomorrow" },
    { field: "dueAt", op: "lt", value: "tomorrow+7d" },
    { field: "doneAt", op: "gte", value: "today-7d" },
  ],
};
const KEYS = ["today", "tomorrow", "tomorrow+7d"] as const;

const EXPECTED: Record<string, Resolved> = {
  "America/Sao_Paulo": {
    today: "2026-09-23T00:00:00-03:00",
    tomorrow: "2026-09-24T00:00:00-03:00",
    "tomorrow+7d": "2026-10-01T00:00:00-03:00",
  },
  UTC: {
    today: "2026-09-24T00:00:00+00:00",
    tomorrow: "2026-09-25T00:00:00+00:00",
    "tomorrow+7d": "2026-10-02T00:00:00+00:00",
  },
  "Asia/Tokyo": {
    today: "2026-09-24T00:00:00+09:00",
    tomorrow: "2026-09-25T00:00:00+09:00",
    "tomorrow+7d": "2026-10-02T00:00:00+09:00",
  },
};

const pick = (resolved: Resolved) =>
  Object.fromEntries(KEYS.map((key) => [key, resolved[key]]));

async function fixture() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
    timezone: "America/Sao_Paulo",
  });
  await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
    name: "Lucas",
  });
  const cookie = await sessionCookieFor(gabriel);
  const asGabriel = withCookie(cookie);
  const agent = await defaultAgentOf(gabriel.id);
  const key = await createKeyByCookie(
    cookie,
    { name: "claude", scopes: ["read"] },
    agent.id,
  );
  const view = await okJson<{ id: string }>(
    await json(
      "/api/v1/saved-views",
      "POST",
      { name: "Datas", filter: FILTER },
      asGabriel,
    ),
    201,
  );
  return { asGabriel, token: key.token, viewId: view.id };
}

describeIntegration("meta.resolved carries the offset of tz everywhere", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(async () => {
    await resetTaskFixtures();
    pinClock(NOW);
  });
  afterEach(releaseClock);
  afterAll(resetTaskFixtures);

  test.each(Object.keys(EXPECTED))(
    "every REST route and MCP tool writes the same strings in %s",
    async (tz) => {
      const { asGabriel, token, viewId } = await fixture();
      const filter = encodeURIComponent(JSON.stringify(FILTER));
      const query = `?tz=${encodeURIComponent(tz)}`;
      const rest = async (path: string) =>
        okJson<WithMeta>(await api(path, { headers: asGabriel }));
      const answers: Record<string, WithMeta> = {
        "POST /tasks/search": await okJson<WithMeta>(
          await json(
            "/api/v1/tasks/search",
            "POST",
            { filter: FILTER, tz },
            asGabriel,
          ),
        ),
        "GET /tasks": await rest(`/api/v1/tasks${query}&filter=${filter}`),
        "GET /views/mine": await viewOk<WithMeta>(asGabriel, "mine", query),
        "GET /views/mine?filter": await viewOk<WithMeta>(
          asGabriel,
          "mine",
          `${query}&filter=${filter}`,
        ),
        "GET /people/:handle/tasks": await rest(
          `/api/v1/people/lucas/tasks${query}&filter=${filter}`,
        ),
        "GET /saved-views/:id/tasks": await rest(
          `/api/v1/saved-views/${viewId}/tasks${query}`,
        ),
        "MCP tasks_search": await toolData<WithMeta>(token, "tasks_search", {
          filter: FILTER,
          tz,
        }),
        "MCP views_mine": await toolData<WithMeta>(token, "views_mine", {
          tz,
        }),
        "MCP person_tasks": (
          await toolData<{ tasks: WithMeta }>(token, "person_tasks", {
            handle: "lucas",
            filter: FILTER,
            tz,
          })
        ).tasks,
      };
      for (const [route, answer] of Object.entries(answers)) {
        expect({ route, tz: answer.meta.tz }).toEqual({ route, tz });
        expect({ route, resolved: pick(answer.meta.resolved) }).toEqual({
          route,
          resolved: EXPECTED[tz] ?? {},
        });
        for (const [expression, iso] of Object.entries(answer.meta.resolved)) {
          expect({ route, expression, iso }).toEqual({
            route,
            expression,
            iso: expect.stringMatching(/T[\d:.]+[+-]\d{2}:\d{2}$/),
          });
        }
      }
      const completed = await rest(
        `/api/v1/people/lucas/tasks/completed${query}`,
      );
      expect(completed.meta.resolved["today-7d"]).toMatch(/[+-]\d{2}:\d{2}$/);
    },
  );
});
