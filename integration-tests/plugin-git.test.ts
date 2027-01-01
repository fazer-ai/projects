import { expect, spyOn, test } from "bun:test";
import * as gitBackend from "@/api/features/agent-plugin/git-http-backend";
import * as gitRepo from "@/api/features/agent-plugin/git-repo";
import { eventsOf } from "@/tests/utils/error-events";
import { describeIntegration } from "@/tests/utils/integration-db";
import { api } from "./helpers/principals";

// NOTE: fazer-ai/projects#1059. Through the whole app, where the SPA's `/*` catch-all is registered
// after the plugin's routes: the bare `/git/plugins.git` is no page, so it is a 404 and never the SPA
// document, on GET and on POST alike.
describeIntegration("the plugin's git address (fazer-ai/projects#1059)", () => {
  test("the bare /git/plugins.git is a 404, never the SPA", async () => {
    for (const init of [undefined, { method: "POST", body: "x" }]) {
      const res = await api("/git/plugins.git", init);
      expect(`${init?.method ?? "GET"} ${res.status}`).toBe(
        `${init?.method ?? "GET"} 404`,
      );
      expect(res.headers.get("content-type") ?? "").not.toContain("html");
    }
    // NOTE: the SPA still answers its own pages, so the 404 is the plugin route's, not a broken app.
    expect((await api("/git")).status).toBe(200);
  });

  // NOTE: fazer-ai/projects#1692. The route answers by itself, past the app's error handler.
  test.each([
    ["the plugin cannot be built", gitRepo, "ensurePluginRepo", 503],
    ["git fails", gitBackend, "invokeGitHttpBackend", 500],
  ] as const)(
    "%s: one event, with its route and method and not its query",
    async (_name, module, name, status) => {
      const broken = spyOn(module as never, name as never).mockRejectedValue(
        new Error("no room: /private/plugins") as never,
      );
      try {
        const events = await eventsOf(async () => {
          const res = await api(
            "/git/plugins.git/info/refs?service=git-upload-pack&key=private-query",
          );
          expect(res.status).toBe(status);
        });
        expect(events.map((event) => event.tags)).toEqual([
          { path: "/git/plugins.git/info/refs", method: "GET" },
        ]);
        expect(JSON.stringify(events)).not.toContain("private");
      } finally {
        broken.mockRestore();
      }
    },
  );
});
