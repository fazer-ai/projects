import { expect, test } from "bun:test";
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
});
