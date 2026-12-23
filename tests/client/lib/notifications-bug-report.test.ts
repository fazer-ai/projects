import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import {
  bugReportUpdateTarget,
  type Notification,
  notificationVerb,
} from "@/client/lib/notifications";
import { type CATALOG_NAMES, strictI18n } from "../../utils/strict-i18n";

// NOTE: fazer-ai/projects#1374. What the team did with a report of the person's own, as the Inbox says
// it, in each catalog alone (a key missing from pt-BR fails here naming it): the status or the reply in
// the first words, and the reply, or the report, on the line under them.
type Update = NonNullable<Notification["bugReportUpdate"]>;
type Words = [string, string | null];

async function words(lng: (typeof CATALOG_NAMES)[number]) {
  const missing: string[] = [];
  const t = (await strictI18n(lng, missing)).t as TFunction;
  return {
    missing,
    say: (update: Partial<Update>): Words => {
      const notification = {
        kind: "bug_report_update" as const,
        review: null,
        bugReportUpdate: {
          id: "12",
          status: null,
          version: null,
          reply: false,
          excerpt: null,
          ...update,
        },
      };
      return [
        notificationVerb(notification, t),
        bugReportUpdateTarget(notification, t),
      ];
    },
  };
}

const CASES: [Partial<Update>, Words, Words][] = [
  [
    { reply: true, excerpt: "Which browser?" },
    ["Report #12: new reply", "Which browser?"],
    ["Relato #12: nova resposta", "Which browser?"],
  ],
  [
    { reply: true },
    ["Report #12: new reply", "Reply with an image"],
    ["Relato #12: nova resposta", "Resposta com imagem"],
  ],
  [
    { status: "accepted", excerpt: "Export hangs" },
    ["Report #12: accepted", "Export hangs"],
    ["Relato #12: aceito", "Export hangs"],
  ],
  [
    { status: "resolved", version: "3.0.0", reply: true, excerpt: "Try now" },
    ["Report #12: fixed in version 3.0.0", "Reply: Try now"],
    ["Relato #12: corrigido na versão 3.0.0", "Resposta: Try now"],
  ],
  [
    { status: "accepted", reply: true },
    ["Report #12: accepted", "Reply with an image"],
    ["Relato #12: aceito", "Resposta com imagem"],
  ],
];

describe("news on a report of the person's own", () => {
  test("reads the same way in both languages, an image alone included", async () => {
    const en = await words("en");
    const pt = await words("pt-BR");
    for (const [update, inEnglish, inPortuguese] of CASES) {
      expect(en.say(update)).toEqual(inEnglish);
      expect(pt.say(update)).toEqual(inPortuguese);
    }
    expect([...en.missing, ...pt.missing]).toEqual([]);
  });
});
