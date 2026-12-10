import { expect, test } from "bun:test";
import config from "@/config";
import { describeIntegration } from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#861. The operator reads the terms of use and privacy policy links on the
// Admin page's limits, read only, each with its variable.
describeIntegration("GET /api/admin/limits, the legal links", () => {
  test("names TERMS_URL and PRIVACY_URL with their values, or null", async () => {
    const operator = await createHuman({
      email: "operadora-861@example.com",
      handle: "operadora861",
      role: "ADMIN",
      orgRole: "owner",
    });
    const cookie = withCookie(await sessionCookieFor(operator));
    const saved = { ...config.legal };
    try {
      config.legal.termsUrl = "https://fazer.ai/termos-projects";
      config.legal.privacyUrl = "https://fazer.ai/privacidade";
      const set = await api("/api/admin/limits", { headers: cookie });
      expect(set.status).toBe(200);
      expect((await set.json()).legal).toEqual({
        terms: {
          variable: "TERMS_URL",
          url: "https://fazer.ai/termos-projects",
        },
        privacy: {
          variable: "PRIVACY_URL",
          url: "https://fazer.ai/privacidade",
        },
      });
      config.legal.termsUrl = null;
      config.legal.privacyUrl = null;
      const unset = await api("/api/admin/limits", { headers: cookie });
      expect((await unset.json()).legal).toEqual({
        terms: { variable: "TERMS_URL", url: null },
        privacy: { variable: "PRIVACY_URL", url: null },
      });
    } finally {
      Object.assign(config.legal, saved);
    }
  });
});
