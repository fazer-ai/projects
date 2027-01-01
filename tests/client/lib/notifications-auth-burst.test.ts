import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import {
  authBurstDetail,
  authBurstTarget,
  notificationVerb,
} from "@/client/lib/notifications";
import { type CATALOG_NAMES, strictI18n } from "../../utils/strict-i18n";

// NOTE: fazer-ai/projects#1671. What the Inbox says of a burst of attempts, in each catalog alone (a key
// missing from pt-BR fails here naming it).
async function words(lng: (typeof CATALOG_NAMES)[number]) {
  const missing: string[] = [];
  const t = (await strictI18n(lng, missing)).t as TFunction;
  const notification = {
    kind: "auth_burst" as const,
    review: null,
    storage: null,
    authBurst: {
      ip: "2001:db8:1:2::/64",
      attempts: 28,
      kinds: {
        signup_code: 1,
        signup: 2,
        sign_in_code: 3,
        sign_in_code_use: 4,
        login: 7,
        password_reset_code: 6,
        password_reset: 5,
      },
      since: "2026-12-30T16:44:00.000Z",
      until: "2026-12-30T16:57:00.000Z",
    },
  };
  const said = [
    notificationVerb(notification, t),
    authBurstTarget(notification, t),
    authBurstDetail(notification, t, lng, "Asia/Tokyo")?.replace(/\s/g, " "),
  ];
  expect(missing).toEqual([]);
  return said;
}

describe("a burst of attempts in the Inbox", () => {
  test("names the address, each kind by how many, and the time in the reader's zone", async () => {
    expect(await words("en")).toEqual([
      "Many sign-in attempts",
      "From 2001:db8:1:2::/64",
      "28 attempts: login refused (7), password reset requested (6), password reset refused (5), sign-in code refused (4), sign-in code requested (3), sign-up refused (2), and sign-up requested (1). Dec 31, 2026, 1:44 – 1:57 AM",
    ]);
    const [verb, target, detail] = await words("pt-BR");
    expect([verb, target]).toEqual([
      "Muitas tentativas de acesso",
      "De 2001:db8:1:2::/64",
    ]);
    expect(detail).toStartWith(
      "28 tentativas: login recusado (7), redefinição de senha pedida (6), redefinição de senha recusada (5), código de acesso recusado (4), código de acesso pedido (3), cadastro recusado (2) e cadastro pedido (1). 31 de dez. de 2026",
    );
  });
});
