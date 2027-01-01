import { describe, expect, test } from "bun:test";
import { PUSH_BODY_MAX } from "@/api/features/notifications/push/push.service";
import { pushText } from "@/api/features/notifications/push/push.text";
import { ATTEMPT_KINDS } from "@/api/lib/attempt-window";
import { inLocale } from "@/api/lib/i18n";

// NOTE: fazer-ai/projects#705. What a push says, in the language of the browser that receives it:
// the task (or project) as the title, who did what as the body, and the comment's excerpt on a line
// of its own.

const ana = { handle: "ana", name: "Ana" };

describe("pushText", () => {
  test("a mention in a comment, in Portuguese and in English", () => {
    const row = {
      kind: "mention" as const,
      payload: {
        task: { id: "7", title: "Revisar o contrato" },
        excerpt: "@lucas olha isso",
      },
      actor: ana,
    };
    expect(inLocale("pt-BR", () => pushText(row))).toEqual({
      title: "Revisar o contrato",
      body: "Ana mencionou você\n@lucas olha isso",
    });
    expect(inLocale("en", () => pushText(row))).toEqual({
      title: "Revisar o contrato",
      body: "Ana mentioned you\n@lucas olha isso",
    });
  });

  test("a reminder has no actor, an actor without a name is their handle, and a project titles its own", () => {
    expect(
      inLocale("pt-BR", () =>
        pushText({
          kind: "reminder",
          payload: { task: { id: "7", title: "Pagar o boleto" } },
          actor: null,
        }),
      ),
    ).toEqual({ title: "Pagar o boleto", body: "Lembrete" });
    expect(
      inLocale("en", () =>
        pushText({
          kind: "comment",
          payload: { project: { id: "3", title: "Site" }, excerpt: "  " },
          actor: { handle: "bot", name: null },
        }),
      ),
    ).toEqual({ title: "Site", body: "@bot commented" });
  });

  // NOTE: fazer-ai/projects#843.
  test("a storage notice says how full, the use in numbers and what happens at the limit", () => {
    const row = (threshold: number, usedBytes: number) => ({
      kind: "storage_threshold" as const,
      payload: { storage: { threshold, usedBytes, allowedBytes: 5e9 } },
      actor: null,
    });
    expect(inLocale("en", () => pushText(row(80, 4.1e9)))).toEqual({
      title: "Storage at 80%",
      body: "4.1 GB of 5 GB in use. At 100%, new attachments are refused. Nothing is deleted.",
    });
    expect(inLocale("pt-BR", () => pushText(row(100, 5e9)))).toEqual({
      title: "O armazenamento está cheio",
      body: "5 GB de 5 GB em uso. Novos anexos são recusados até liberar espaço. Nada foi apagado.",
    });
    // NOTE: a file refused with room left: "full" would contradict the numbers.
    expect(inLocale("en", () => pushText(row(100, 4.9e9)))).toEqual({
      title: "An attachment did not fit in the storage",
      body: "4.9 GB of 5 GB in use. Attachments larger than the room left are refused. Nothing was deleted.",
    });
  });

  test("a review event names the person a reminder is about, and a row with nothing to title it says Notifications", () => {
    expect(
      inLocale("pt-BR", () =>
        pushText({
          kind: "review",
          payload: {
            task: { id: "7", title: "Contrato" },
            review: {
              event: "reminder",
              requestedBy: { handle: "gabriel", name: "Gabriel" },
            },
          },
          actor: null,
        }),
      ).body,
    ).toBe("Gabriel continua esperando a sua revisão");
    expect(
      inLocale("en", () =>
        pushText({
          kind: "review",
          payload: { review: { event: "changes_requested" } },
          actor: ana,
        }),
      ),
    ).toEqual({ title: "Notifications", body: "Ana asked for changes" });
    // NOTE: an event this version does not know reads as the request itself.
    expect(
      inLocale("en", () =>
        pushText({
          kind: "review",
          payload: { review: { event: "something_new" } },
          actor: ana,
        }),
      ).body,
    ).toBe("Ana asked for your review");
  });

  // NOTE: fazer-ai/projects#1251. A push shows on a lock screen: a bug report's says only that one
  // arrived, never what it says.
  test("a new bug report says only that one arrived, in the browser's language", () => {
    const row = {
      kind: "bug_report" as const,
      payload: { reportId: "12", excerpt: "secret text" },
      actor: null,
    };
    expect(inLocale("en", () => pushText(row))).toEqual({
      title: "New bug report",
      body: "Open it in the Admin to read it.",
    });
    expect(inLocale("pt-BR", () => pushText(row))).toEqual({
      title: "Novo relato de problema",
      body: "Abra no Admin para ler.",
    });
  });

  // NOTE: fazer-ai/projects#1374. The same for the answer to one's own report: no reply, no status.
  test("news on one's own report says only that there is some", () => {
    const row = {
      kind: "bug_report_update" as const,
      payload: { reportId: "12", status: "accepted", excerpt: "secret text" },
      actor: null,
    };
    expect(inLocale("en", () => pushText(row))).toEqual({
      title: "News on a problem you reported",
      body: "Open it to read.",
    });
    expect(inLocale("pt-BR", () => pushText(row))).toEqual({
      title: "Novidade em um problema que você relatou",
      body: "Abra para ler.",
    });
  });

  // NOTE: fazer-ai/projects#1671.
  test("a burst of attempts says from where, how many of each kind and when, on the operator's clock", () => {
    const row = {
      kind: "auth_burst" as const,
      payload: {
        ip: "203.0.113.7",
        attempts: 23,
        kinds: { login: 3, password_reset_code: 20 },
        since: "2026-12-30T19:44:00.000Z",
        until: "2026-12-30T19:52:00.000Z",
        timeZone: "America/Sao_Paulo",
      },
      actor: null,
    };
    const en = inLocale("en", () => pushText(row));
    expect(en.title).toBe("Many sign-in attempts from 203.0.113.7");
    expect(en.body).toStartWith(
      "23 attempts: password reset requested (20) and login refused (3). Dec 30, 2026",
    );
    const pt = inLocale("pt-BR", () => pushText(row));
    expect(pt.title).toBe("Muitas tentativas de acesso de 203.0.113.7");
    expect(pt.body).toStartWith(
      "23 tentativas: redefinição de senha pedida (20) e login recusado (3). 30 de dez. de 2026",
    );
    expect(pt.body).toMatch(/16:44.+16:52.+BRT/);
    // NOTE: the longest one, every kind and over midnight, is not cut on its way out.
    const all = Object.fromEntries(ATTEMPT_KINDS.map((kind) => [kind, 176]));
    const longest = inLocale("pt-BR", () =>
      pushText({
        ...row,
        payload: {
          ...row.payload,
          attempts: 1232,
          kinds: all,
          since: "2026-12-31T02:58:00.000Z",
          until: "2026-12-31T03:04:00.000Z",
        },
      }),
    );
    expect(longest.body.length).toBeLessThanOrEqual(PUSH_BODY_MAX);
  });
});
