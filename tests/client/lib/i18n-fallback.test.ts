import { expect, test } from "bun:test";
import i18n from "@/client/lib/i18n";

// NOTE: #114. The parser writes a new key empty outside English; until someone translates it, the
// pt-BR screen shows the English text, never an empty label.
test("an empty pt-BR value falls back to English on screen", () => {
  i18n.addResource("en", "translation", "zz114.pending", "Still in English");
  i18n.addResource("pt-BR", "translation", "zz114.pending", "");
  expect(i18n.t("zz114.pending", { lng: "pt-BR" })).toBe("Still in English");
});
