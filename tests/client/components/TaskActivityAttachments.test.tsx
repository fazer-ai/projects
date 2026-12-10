/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { useDescribeActivity } from "@/client/components/tasks/TaskActivityFeed";
import { MeContext } from "@/client/contexts/MeContext";
import i18n from "@/client/lib/i18n";
import type { TaskActivity } from "@/client/lib/tasks";

// NOTE: fazer-ai/projects#210. The three attachment activities name the file in the task's feed;
// before, the feed fell to its default and showed the raw action ("@carla task.attachment_added").

const original = i18n.language;
afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(original);
});

function describeWith() {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MeContext.Provider
      value={{ me: undefined, timezone: "UTC", refresh: async () => {} }}
    >
      {children}
    </MeContext.Provider>
  );
  return renderHook(() => useDescribeActivity("UTC"), { wrapper }).result
    .current;
}

function activity(action: string): TaskActivity {
  return {
    action,
    meta: {
      attachmentId: "7",
      fileName: "logo.png",
      contentType: "image/png",
      size: 1024,
    },
    before: null,
    after: null,
  } as unknown as TaskActivity;
}

describe("the feed names each attachment activity with its file", () => {
  for (const [lng, expected] of [
    [
      "en",
      {
        "task.attachment_added": "attached logo.png",
        "task.attachment_removed": "removed the attachment logo.png",
        "task.attachment_restored": "restored the attachment logo.png",
      },
    ],
    [
      "pt-BR",
      {
        "task.attachment_added": "anexou logo.png",
        "task.attachment_removed": "removeu o anexo logo.png",
        "task.attachment_restored": "restaurou o anexo logo.png",
      },
    ],
  ] as const) {
    test(`${lng}: a sentence for each, never the identifier`, async () => {
      await i18n.changeLanguage(lng);
      const describeActivity = describeWith();
      for (const [action, sentence] of Object.entries(expected)) {
        const text = describeActivity(activity(action));
        expect(text).toBe(sentence);
        expect(text).not.toContain(action);
        expect(text).not.toContain("task.");
      }
    });
  }
});
