import { describe, expect, test } from "bun:test";
import { reasonWithout } from "@/api/features/deletion/account-deletion.jobs";

// NOTE: fazer-ai/projects#944, Codex r3 on #965. The reason kept on an erased account's requests names
// nobody: every address, handle and name the person had, a one-character name included.
describe("reasonWithout", () => {
  test("takes out current and former identity, short names too", () => {
    expect(
      reasonWithout(
        "pedido de 李 e de ana@example.com (@ana-antiga), ticket 9",
        {
          emails: ["ana@example.com"],
          handles: ["ana-nova", "ana-antiga"],
          names: ["李", "Ana Antiga"],
          others: new Set<string>(),
        },
      ),
    ).toBe(
      "pedido de conta excluída e de conta excluída (conta excluída), ticket 9",
    );
    expect(
      reasonWithout(null, {
        emails: [],
        handles: ["ana"],
        names: [],
        others: new Set<string>(),
      }),
    ).toBeNull();
  });

  // NOTE: fazer-ai/projects#1630.
  test("keeps the mention of someone else who exists, and takes the rest out", () => {
    const person = {
      emails: [],
      handles: ["ana"],
      names: ["Ana"],
      others: new Set(["ana.maria", "ana-maria", "bia.ana"]),
    };
    const kept = "de @ana.maria. E @Ana-Maria, (@bia.ana)";
    expect(reasonWithout(kept, person)).toBe(kept);
    expect(reasonWithout("de @ana. Ligou @Ana, e Ana... @ana-", person)).toBe(
      "de conta excluída. Ligou conta excluída, e conta excluída... conta excluída-",
    );
    expect(reasonWithout("@ana-agente e @ana.outra", person)).toBe(
      "conta excluída-agente e conta excluída.outra",
    );
  });

  // NOTE: fazer-ai/projects#1679.
  test("a handle that ends in _ or - is not taken for someone else's shorter one, nor theirs for it", () => {
    const named = (handle: string, other: string) => ({
      emails: [],
      handles: [handle],
      names: [],
      others: new Set([other]),
    });
    expect(reasonWithout("de @ana_, @Ana- e @ana.", named("ana_", "ana"))).toBe(
      "de conta excluída, @Ana- e @ana.",
    );
    expect(reasonWithout("de @ana-.", named("ana-", "ana"))).toBe(
      "de conta excluída.",
    );
    expect(reasonWithout("de @ana_ e @ana", named("ana", "ana_"))).toBe(
      "de @ana_ e conta excluída",
    );
  });

  test("a name joined to a mention, and an e-mail's domain, still go", () => {
    const gone = "conta excluída";
    expect(
      reasonWithout("de @joao.silva-João, @João e x@joao.silva.example", {
        emails: [],
        handles: ["joao.silva"],
        names: ["João"],
        others: new Set(["joao.silva.example"]),
      }),
    ).toBe(`de ${gone}-${gone}, @${gone} e x@${gone}.example`);
  });
});
