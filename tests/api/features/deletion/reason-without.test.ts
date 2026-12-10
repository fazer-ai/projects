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
        },
      ),
    ).toBe(
      "pedido de conta excluída e de conta excluída (conta excluída), ticket 9",
    );
    expect(
      reasonWithout(null, { emails: [], handles: ["ana"], names: [] }),
    ).toBeNull();
  });
});
