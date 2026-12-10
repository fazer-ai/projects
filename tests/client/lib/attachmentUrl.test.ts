import { describe, expect, test } from "bun:test";
import {
  attachmentFileKind,
  attachmentKindOf,
  fileExtension,
  isRelativePath,
  resolveRelativeImage,
  splitFileName,
} from "@/client/lib/attachmentUrl";

// NOTE: fazer-ai/projects#210. The chip's icon comes from the extension of a name anyone can write in
// markdown, so an extension that names a property of Object.prototype must reach "other" like any
// unknown one, not an inherited function (Codex r22 on #234).
describe("attachmentFileKind", () => {
  test("known extensions, in any case", () => {
    expect(attachmentFileKind("contrato.PDF")).toBe("pdf");
    expect(attachmentFileKind("tela.png")).toBe("image");
    expect(attachmentFileKind("dados.xlsx")).toBe("spreadsheet");
    expect(attachmentFileKind("sem-extensao")).toBe("other");
    expect(attachmentFileKind("arquivo.xyz")).toBe("other");
  });

  test("an extension named like an Object.prototype property is other", () => {
    for (const extension of [
      "constructor",
      "toString",
      "__proto__",
      "hasOwnProperty",
      "valueOf",
      "isPrototypeOf",
      "propertyIsEnumerable",
      "toLocaleString",
      "__defineGetter__",
    ]) {
      expect(attachmentFileKind(`notas.${extension}`)).toBe("other");
    }
  });
});

// NOTE: fazer-ai/projects#268. A row without preview says what the file is: an icon by kind, from the
// declared type when it says something and from the extension otherwise, the extension as a badge,
// and a name split so the extension stays visible when the rest is truncated.
describe("attachmentKindOf", () => {
  test("the declared type decides when it is specific", () => {
    expect(attachmentKindOf("gravacao", "audio/mpeg")).toBe("audio");
    expect(attachmentKindOf("video.bin", "video/mp4")).toBe("video");
    expect(attachmentKindOf("contrato", "application/pdf")).toBe("pdf");
    expect(attachmentKindOf("foto", "image/jpeg")).toBe("image");
    expect(attachmentKindOf("pacote", "application/zip")).toBe("archive");
    expect(
      attachmentKindOf(
        "planilha",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      ),
    ).toBe("spreadsheet");
    expect(
      attachmentKindOf(
        "briefing",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ),
    ).toBe("document");
    expect(
      attachmentKindOf(
        "apresentacao",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      ),
    ).toBe("presentation");
  });

  test("a generic type falls back to the extension, and an unknown one to other", () => {
    expect(attachmentKindOf("briefing.docx", "application/octet-stream")).toBe(
      "document",
    );
    expect(attachmentKindOf("deck.pptx", "application/octet-stream")).toBe(
      "presentation",
    );
    expect(
      attachmentKindOf("audio-reuniao.MP3", "application/octet-stream"),
    ).toBe("audio");
    expect(attachmentKindOf("script.ts", "application/octet-stream")).toBe(
      "code",
    );
    expect(attachmentKindOf("dados.qzx", "application/octet-stream")).toBe(
      "other",
    );
    expect(attachmentKindOf("notas.constructor", "")).toBe("other");
  });
});

describe("fileExtension and splitFileName", () => {
  test("the extension is the badge, uppercased, and absent when there is none or it is not one", () => {
    expect(fileExtension("relatório final.pdf")).toBe("PDF");
    expect(fileExtension("planilha.xlsx")).toBe("XLSX");
    expect(fileExtension("arquivo.tar.gz")).toBe("GZ");
    expect(fileExtension("sem-extensao")).toBeNull();
    expect(fileExtension(".env")).toBeNull();
    expect(fileExtension("nome.")).toBeNull();
    expect(fileExtension("frase com ponto. e espaço")).toBeNull();
    expect(fileExtension("muito.extensaolonga")).toBeNull();
  });

  test("the name splits before its extension, so the extension can stay visible", () => {
    expect(splitFileName("proposta.final.revisada.pdf")).toEqual({
      stem: "proposta.final.revisada",
      extension: ".pdf",
    });
    expect(splitFileName("sem-extensao")).toEqual({
      stem: "sem-extensao",
      extension: "",
    });
    expect(splitFileName(".env")).toEqual({ stem: ".env", extension: "" });
  });
});

// NOTE: fazer-ai/projects#305. A relative image of an attached markdown, against the task's files:
// the path's last segment, URL-decoded, compared without case; exactly one match, and a raster image,
// or nothing.
describe("resolveRelativeImage", () => {
  const file = (id: string, fileName: string, kind = "image") => ({
    fileName,
    url: `/api/v1/attachments/${id}/content`,
    kind,
  });
  const files = [
    file("1", "logo.png"),
    file("2", "Tela Inicial.png"),
    file("3", "dup.png"),
    file("4", "Dup.png"),
    file("5", "icone.svg", "file"),
    file("6", "guia.pdf", "pdf"),
    file("7", "100%.png"),
    file("8", "ação.png"),
    file("9", "..", "image"),
  ];

  test.each([
    ["logo.png", "1"],
    ["./logo.png", "1"],
    ["../logo.png", "1"],
    ["a/b/c/logo.png", "1"],
    ["LOGO.PNG", "1"],
    ["logo.png?raw=1", "1"],
    ["logo.png#top", "1"],
    ["a\\logo.png", "1"],
    ["img/Tela%20Inicial.png", "2"],
    ["tela inicial.png", "2"],
    ["100%25.png", "7"],
    ["a%C3%A7%C3%A3o.png", "8"],
    ["ac\u0327a\u0303o.png", "8"],
  ])("%p resolves to attachment %p", (src, id) => {
    expect(resolveRelativeImage(src, files)).toBe(
      `/api/v1/attachments/${id}/content`,
    );
  });

  test.each([
    "falta.png",
    "dup.png",
    "x/DUP.png",
    "icone.svg",
    "guia.pdf",
    "/logo.png",
    "\\logo.png",
    "//example.com/logo.png",
    "https://example.com/logo.png",
    "HTTPS://example.com/logo.png",
    "data:image/png;base64,AAAA",
    "javascript:logo.png",
    "logo.png/",
    "?logo.png",
    "#logo.png",
    "",
    "   ",
    "%E0%A4%A.png",
    "..",
    "img/..",
    "%2E%2E",
    ".",
  ])("%p stays unresolved", (src) => {
    expect(resolveRelativeImage(src, files)).toBeUndefined();
  });

  test("a match whose address is not an attachment's content route stays unresolved", () => {
    expect(
      resolveRelativeImage("logo.png", [
        {
          fileName: "logo.png",
          url: "https://example.com/logo.png",
          kind: "image",
        },
      ]),
    ).toBeUndefined();
  });
});

// NOTE: fazer-ai/projects#305. Which sources the viewer reads as relative to the markdown, and so draws
// as written, with no link, when they resolve to no file.
describe("isRelativePath", () => {
  test.each([
    "inexistente.png",
    "./logo.png",
    "../a/logo.png",
    "a\\logo.png",
    "logo.png/",
    "logo.png?raw=1",
    "%E0%A4%A.png",
  ])("%p is relative", (src) => {
    expect(isRelativePath(src)).toBe(true);
  });

  test.each([
    "/logo.png",
    "\\logo.png",
    "//example.com/logo.png",
    "https://example.com/logo.png",
    "mailto:a@b.c",
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "#logo.png",
    "?logo.png",
    "",
    "   ",
  ])("%p is not", (src) => {
    expect(isRelativePath(src)).toBe(false);
  });
});
