import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import { notificationVerb, storageTarget } from "@/client/lib/notifications";
import { type CATALOG_NAMES, strictI18n } from "../../utils/strict-i18n";

// NOTE: fazer-ai/projects#843. What the Inbox says of a storage notice, in each catalog alone (a key
// missing from pt-BR fails here naming it).
async function words(
  lng: (typeof CATALOG_NAMES)[number],
  threshold: number,
  usedBytes: number,
) {
  const missing: string[] = [];
  const t = (await strictI18n(lng, missing)).t as TFunction;
  const notification = {
    kind: "storage_threshold" as const,
    review: null,
    storage: { threshold, usedBytes, allowedBytes: 10e6 },
  };
  const said = [
    notificationVerb(notification, t),
    storageTarget(notification, t, lng),
  ];
  expect(missing).toEqual([]);
  return said;
}

describe("a storage notice in the Inbox", () => {
  test("says the threshold and the use in numbers", async () => {
    expect(await words("pt-BR", 80, 8.2e6)).toEqual([
      "Armazenamento em 80%",
      "8,2 MB de 10 MB em uso",
    ]);
    expect(await words("en", 100, 10e6)).toEqual([
      "Storage is full",
      "10 MB of 10 MB in use",
    ]);
  });

  test("a file refused with room left did not fit; the storage is not said to be full", async () => {
    expect(await words("pt-BR", 100, 9.6e6)).toEqual([
      "Um anexo não coube no armazenamento",
      "9,6 MB de 10 MB em uso",
    ]);
  });
});
