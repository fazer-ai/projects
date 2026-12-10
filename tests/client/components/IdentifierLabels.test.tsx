/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { LINK_KIND_INPUTS } from "@/api/features/tasks/links/links.rules";
import { useLinkKindLabel } from "@/client/components/tasks/TaskLinks";
import { notificationVerb } from "@/client/lib/notifications";
import { reviewVerb } from "@/client/lib/reviews";
import { NOTIFICATION_KINDS, REVIEW_EVENTS } from "@/shared/notifications";
import { CATALOG_NAMES, strictI18n } from "../../utils/strict-i18n";

// NOTE: fazer-ai/projects#278. The other identifiers the API hands the screens by name: a
// notification's kind, a review's event and a link's kind. Each value of the API's own list reads
// as a sentence in both catalogs (`strictI18n` reports a key missing from either), and a value this
// client does not know reads as a neutral one, never as itself.

afterEach(cleanup);

function looksRaw(text: string, value: string): boolean {
  return !text.trim() || text === value || /\w\.\w/.test(text);
}

describe("every identifier the API sends has a label in both catalogs", () => {
  for (const lng of CATALOG_NAMES) {
    test(`${lng}: notification kinds and review events`, async () => {
      const missing: string[] = [];
      const { t } = await strictI18n(lng, missing);
      const raw: string[] = [];
      for (const kind of NOTIFICATION_KINDS) {
        const text = notificationVerb({ kind, review: null }, t);
        if (looksRaw(text, kind)) raw.push(`${kind} -> ${text}`);
      }
      for (const event of REVIEW_EVENTS) {
        const text = notificationVerb({ kind: "review", review: { event } }, t);
        if (looksRaw(text, event)) raw.push(`review ${event} -> ${text}`);
      }
      expect(raw).toEqual([]);
      expect(missing).toEqual([]);
    });

    test(`${lng}: link kinds`, async () => {
      const missing: string[] = [];
      const instance = await strictI18n(lng, missing);
      const wrapper = ({ children }: { children: ReactNode }) => (
        <I18nextProvider i18n={instance}>{children}</I18nextProvider>
      );
      const label = renderHook(() => useLinkKindLabel(), { wrapper }).result
        .current;
      const raw = LINK_KIND_INPUTS.map((kind) => ({
        kind,
        text: label(kind),
      })).filter(({ kind, text }) => looksRaw(text, kind));
      expect(raw).toEqual([]);
      expect(missing).toEqual([]);
    });
  }

  // NOTE: fazer-ai/projects#336. An approval that gave the task back says so, apart from the one that
  // completed it.
  test("an approval that returned the task reads apart from one that completed it", async () => {
    const { t } = await strictI18n("pt-BR", []);
    expect(reviewVerb({ event: "returned" }, t)).toBe(
      "aprovou seu pedido e devolveu a tarefa para você",
    );
    expect(reviewVerb({ event: "approved" }, t)).toBe("aprovou seu pedido");
  });

  test("a value this client does not know reads as a neutral sentence", async () => {
    const instance = await strictI18n("pt-BR", []);
    const { t } = instance;
    expect(notificationVerb({ kind: "digest" as never, review: null }, t)).toBe(
      "enviou uma notificação",
    );
    expect(reviewVerb({ event: "escalated" as never }, t)).toBe(
      "atualizou um pedido de revisão",
    );
    expect(reviewVerb(null, t)).toBe("pediu sua revisão");
    const wrapper = ({ children }: { children: ReactNode }) => (
      <I18nextProvider i18n={instance}>{children}</I18nextProvider>
    );
    const label = renderHook(() => useLinkKindLabel(), { wrapper }).result
      .current;
    expect(label("MIRRORS" as never)).toBe("Vinculada a");
  });
});
