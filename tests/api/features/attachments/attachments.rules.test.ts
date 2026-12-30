import { describe, expect, test } from "bun:test";
import {
  base64DecodedSize,
  contentDispositionHeader,
  curlLine,
  decodeTextPreview,
  dispositionFor,
  isRasterImage,
  mediaTypeOf,
  normalizeContentType,
  previewKindOf,
  sanitizeFileName,
  TEXT_PREVIEW_MAX_BYTES,
} from "@/api/features/attachments/attachments.rules";
import { attachmentsSettingsFromEnv } from "@/api/features/attachments/attachments.settings";
import { parseAttachmentsConfig } from "@/config";

// NOTE: fazer-ai/projects#210, the pure pieces: which files may preview inline, how a name reaches a
// header and a shell, and the configuration that turns the feature on.

describe("previewKindOf", () => {
  // NOTE: fazer-ai/projects#268. What the in-app viewer may show: a raster image through the content
  // route, a PDF through the preview route on the bucket's origin, and nothing else.
  test("png, jpeg, gif and webp open as images and a PDF as a document, with or without parameters and in any case", () => {
    for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
      expect(previewKindOf(type, "x")).toBe("image");
    }
    expect(previewKindOf("application/pdf", "x")).toBe("pdf");
    expect(previewKindOf("Application/PDF; charset=binary", "x")).toBe("pdf");
  });

  test("svg, html, office files, archives and unknown types never preview, whatever their name says", () => {
    for (const [type, name] of [
      ["image/svg+xml", "logo.svg"],
      ["image/svg+xml", "logo.txt"],
      ["text/html", "pagina.html"],
      ["text/html", "notas.md"],
      ["application/xhtml+xml", "pagina.xhtml"],
      ["application/octet-stream", "pagina.html"],
      ["application/octet-stream", "pagina.htm"],
      // NOTE: the name wins over a type that would preview, and the type over a name that would.
      ["text/plain", "pagina.html"],
      ["text/plain", "pagina.xhtml"],
      ["application/json", "dados.htm"],
      ["text/plain", "logo.svg"],
      ["audio/mpeg", "logo.svg"],
      ["image/png", "logo.svg"],
      ["application/octet-stream", "logo.svg"],
      ["application/x-pdf", "a.bin"],
      ["application/pdf+xml", "a.bin"],
      ["application/octet-stream", "dados.bin"],
      [
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "briefing.docx",
      ],
      ["application/zip", "referencias.zip"],
      ["application/octet-stream", "planilha.xlsx"],
      ["not a type", "x"],
      ["", ""],
    ] as const) {
      expect(previewKindOf(type, name)).toBeNull();
    }
  });
});

// NOTE: fazer-ai/projects#294. Text, code, markdown, CSV/TSV and JSON preview as text through the app's
// own text route; audio and video stream from the bucket's origin. The declared type of a text file is
// often generic (a browser sends `.ts` as `video/mp2t`, `.md` and `.yml` as nothing), so the name
// decides those; HTML and SVG never preview, whatever the name or the type says.
describe("previewKindOf for #294", () => {
  test("text and code by type or by extension", () => {
    for (const [type, name] of [
      ["text/plain", "notas.txt"],
      ["application/octet-stream", "servidor.log"],
      ["video/mp2t", "index.ts"],
      ["application/octet-stream", "App.tsx"],
      ["text/javascript", "main.js"],
      ["application/octet-stream", "script.py"],
      ["application/octet-stream", "consulta.sql"],
      ["application/x-sh", "deploy.sh"],
      ["application/octet-stream", "compose.yml"],
      ["application/octet-stream", "config.yaml"],
      ["application/octet-stream", "pyproject.toml"],
      ["application/octet-stream", "setup.ini"],
      ["application/octet-stream", ".env.example"],
      ["text/plain", "LEIAME"],
    ] as const) {
      expect([type, name, previewKindOf(type, name)]).toEqual([
        type,
        name,
        "text",
      ]);
    }
  });

  test("markdown, csv, tsv and json by type or extension", () => {
    expect(previewKindOf("text/markdown", "notas")).toBe("markdown");
    expect(previewKindOf("application/octet-stream", "LEIA.MD")).toBe(
      "markdown",
    );
    expect(previewKindOf("text/csv", "dados")).toBe("csv");
    expect(previewKindOf("application/vnd.ms-excel", "export.csv")).toBe("csv");
    expect(previewKindOf("text/tab-separated-values", "x")).toBe("tsv");
    expect(previewKindOf("application/octet-stream", "dados.tsv")).toBe("tsv");
    expect(previewKindOf("application/json", "x")).toBe("json");
    expect(previewKindOf("application/octet-stream", "pacote.json")).toBe(
      "json",
    );
  });

  test("audio and video by type, or by extension under a generic type", () => {
    expect(previewKindOf("audio/mpeg", "reuniao.mp3")).toBe("audio");
    expect(previewKindOf("audio/mp4", "nota.m4a")).toBe("audio");
    expect(previewKindOf("audio/ogg", "x")).toBe("audio");
    expect(previewKindOf("audio/wav", "x")).toBe("audio");
    expect(previewKindOf("application/octet-stream", "voz.mp3")).toBe("audio");
    expect(previewKindOf("video/mp4", "demo.mp4")).toBe("video");
    expect(previewKindOf("video/webm", "x")).toBe("video");
    expect(previewKindOf("video/quicktime", "tela.mov")).toBe("video");
    expect(previewKindOf("application/octet-stream", "tela.mov")).toBe("video");
    // NOTE: a type no browser plays is not offered.
    expect(previewKindOf("audio/x-ms-wma", "x.wma")).toBeNull();
    expect(previewKindOf("video/x-msvideo", "x.avi")).toBeNull();
  });

  test("the media type the bucket is told to serve is always audio/* or video/* from a fixed list", () => {
    expect(mediaTypeOf("audio/mpeg", "x.mp3")).toBe("audio/mpeg");
    expect(mediaTypeOf("application/octet-stream", "x.mp3")).toBe("audio/mpeg");
    expect(mediaTypeOf("application/octet-stream", "x.mov")).toBe(
      "video/quicktime",
    );
    expect(mediaTypeOf("application/octet-stream", "x.m4a")).toBe("audio/mp4");
    expect(mediaTypeOf("text/html", "x.mp4")).toBeNull();
    expect(mediaTypeOf("image/svg+xml", "x.mp3")).toBeNull();
    expect(mediaTypeOf("application/octet-stream", "x.bin")).toBeNull();
  });
});

describe("decodeTextPreview", () => {
  const encode = (text: string) => new TextEncoder().encode(text);

  test("the cap is 1 MiB", () => {
    expect(TEXT_PREVIEW_MAX_BYTES).toBe(1024 * 1024);
  });

  test("a file within the cap comes back whole", () => {
    const bytes = encode("olá, mundo\n<script>alert(1)</script>");
    expect(decodeTextPreview(bytes, bytes.byteLength, 100)).toEqual({
      text: "olá, mundo\n<script>alert(1)</script>",
      shownBytes: bytes.byteLength,
      truncated: false,
    });
  });

  test("a cut never splits a multibyte character, at every position one could land", () => {
    // NOTE: 2, 3 and 4 byte characters, so the cap lands inside each of them somewhere.
    const text = "aé€😀".repeat(20);
    const bytes = encode(text);
    for (let cap = 1; cap < bytes.byteLength; cap++) {
      const shown = decodeTextPreview(
        bytes.subarray(0, cap),
        bytes.byteLength,
        cap,
      );
      if (!shown) throw new Error(`refused at ${cap}`);
      expect(shown.truncated).toBe(true);
      expect(shown.shownBytes).toBeLessThanOrEqual(cap);
      expect(shown.shownBytes).toBeGreaterThan(cap - 4);
      expect(text.startsWith(shown.text)).toBe(true);
      expect(encode(shown.text).byteLength).toBe(shown.shownBytes);
      expect(shown.text.includes("\uFFFD")).toBe(false);
    }
  });

  test("invalid UTF-8, Latin-1 and binary are refused instead of shown as mojibake", () => {
    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x20, 0x61]);
    expect(decodeTextPreview(latin1, latin1.byteLength, 100)).toBeNull();
    const binary = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x14]);
    expect(decodeTextPreview(binary, binary.byteLength, 100)).toBeNull();
    // NOTE: valid UTF-8 with a NUL is a binary file, not text.
    const nul = encode("abc\u0000def");
    expect(decodeTextPreview(nul, nul.byteLength, 100)).toBeNull();
    // NOTE: a broken sequence in the middle is refused even when the cut is clean.
    const broken = new Uint8Array([...encode("ab"), 0xc3, ...encode("cd")]);
    expect(decodeTextPreview(broken, broken.byteLength, 100)).toBeNull();
  });
});

describe("dispositionFor", () => {
  test("png, jpeg, gif and webp preview inline; everything else, html, svg and pdf included, is an attachment", () => {
    for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
      expect(isRasterImage(type)).toBe(true);
      expect(dispositionFor(type, false)).toBe("inline");
    }
    for (const type of [
      "text/html",
      "image/svg+xml",
      "application/pdf",
      "application/xhtml+xml",
      "text/xml",
      "application/octet-stream",
      "image/bmp",
      "text/plain",
    ]) {
      expect(isRasterImage(type)).toBe(false);
      expect(dispositionFor(type, false)).toBe("attachment");
    }
  });

  test("a download request makes even an image an attachment", () => {
    expect(dispositionFor("image/png", true)).toBe("attachment");
  });

  test("a type is compared without case and without parameters", () => {
    expect(isRasterImage("IMAGE/PNG")).toBe(true);
    expect(normalizeContentType("Image/PNG; charset=binary")).toBe("image/png");
    expect(normalizeContentType("not a type")).toBeNull();
    expect(normalizeContentType("")).toBeNull();
  });
});

describe("contentDispositionHeader", () => {
  test("carries an ASCII fallback and the UTF-8 name, with nothing that breaks the header", () => {
    const header = contentDispositionHeader(
      "attachment",
      'relatório "final";\r\nx.pdf',
    );
    expect(header.startsWith("attachment; ")).toBe(true);
    expect(header).not.toContain("\r");
    expect(header).not.toContain("\n");
    expect(header).toContain(
      `filename*=UTF-8''${encodeURIComponent('relatório "final"; x.pdf').replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    );
    const fallback = /filename="([^"]*)"/.exec(header)?.[1] ?? "";
    expect(fallback).not.toContain('"');
    expect(/^[\x20-\x7e]*$/.test(fallback)).toBe(true);
  });
});

describe("sanitizeFileName", () => {
  test("keeps the name as written, minus paths and control characters", () => {
    expect(sanitizeFileName("manual da marca.pdf")).toBe("manual da marca.pdf");
    expect(sanitizeFileName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFileName("C:\\Users\\a\\b.txt")).toBe("b.txt");
    expect(sanitizeFileName("a\u0000b\nc.txt")).toBe("abc.txt");
    expect(sanitizeFileName("   ")).toBe("arquivo");
    expect(sanitizeFileName("..")).toBe("arquivo");
    expect(Array.from(sanitizeFileName("é".repeat(400))).length).toBe(255);
  });
});

describe("base64DecodedSize", () => {
  test("is the decoded length without decoding, padding included", () => {
    for (const size of [0, 1, 2, 3, 4, 5, 1000, 5 * 1024 * 1024 + 1]) {
      const encoded = Buffer.alloc(size).toString("base64");
      expect(base64DecodedSize(encoded)).toBe(size);
    }
  });
});

describe("curlLine", () => {
  test("is one ready command with the file, the headers and the URL, quoted for a POSIX shell", async () => {
    const line = curlLine("relatório do cliente.pdf", {
      url: "https://bucket.example/attachments/x?X-Amz-Signature=abc&b=1",
      headers: { "content-type": "application/pdf" },
    });
    expect(line).toStartWith("curl ");
    expect(line).toContain("-T 'relatório do cliente.pdf'");
    expect(line).toContain("-H 'content-type: application/pdf'");
    expect(line).toContain(
      "'https://bucket.example/attachments/x?X-Amz-Signature=abc&b=1'",
    );
  });

  test("brackets and braces in a name are never a curl glob, and a file named - is never stdin", () => {
    for (const name of ["report[1].pdf", "report{a,b}.pdf"]) {
      const line = curlLine(name, { url: "https://x.example/k", headers: {} });
      expect(line.split(" ")).toContain("--globoff");
      expect(line).toContain(`-T '${name}'`);
    }
    expect(
      curlLine("-", { url: "https://x.example/k", headers: {} }),
    ).toContain("-T './-'");
  });

  test("a name made to break out of the quotes stays one argument", async () => {
    const name = "a'; touch pwned; echo '.txt";
    const line = curlLine(name, { url: "https://x.example/k", headers: {} });
    const child = Bun.spawn(
      ["sh", "-c", line.replace(/^curl /, "printf '%s\\n' ")],
      { stdout: "pipe" },
    );
    const printed = (await new Response(child.stdout).text()).split("\n");
    expect(printed).toContain(name);
  });
});

describe("parseAttachmentsConfig", () => {
  const full = {
    endpoint: "https://acc.r2.cloudflarestorage.com",
    bucket: "projects-attachments",
    accessKeyId: "id",
    secretAccessKey: "secret",
  };

  test("outside production, no variable is the feature off", () => {
    expect(parseAttachmentsConfig({}, false)).toBeNull();
    expect(
      parseAttachmentsConfig(
        { endpoint: " ", bucket: "", region: "auto" },
        false,
      ),
    ).toBeNull();
  });

  test("the four together turn it on with the defaults: 100 MB, 5 MB inline, a URL alive for five minutes, region auto", () => {
    expect(parseAttachmentsConfig(full, false)).toEqual({
      ...full,
      region: "auto",
      maxBytes: 100_000_000,
      inlineMaxBytes: 5_000_000,
      urlTtlSeconds: 300,
    });
  });

  test("some but not all of the four refuse to boot, naming the missing ones", () => {
    expect(() =>
      parseAttachmentsConfig({ ...full, secretAccessKey: "" }, false),
    ).toThrow(/ATTACHMENTS_S3_SECRET_ACCESS_KEY/);
  });

  test("an endpoint that is not an http(s) URL, or a limit that is not a positive number, refuses to boot", () => {
    expect(() =>
      parseAttachmentsConfig({ ...full, endpoint: "r2.example" }, false),
    ).toThrow(/ATTACHMENTS_S3_ENDPOINT/);
    expect(() =>
      parseAttachmentsConfig({ ...full, maxBytes: "0" }, false),
    ).toThrow(/ATTACHMENTS_MAX_BYTES/);
    expect(() =>
      parseAttachmentsConfig({ ...full, urlTtlSeconds: "abc" }, false),
    ).toThrow(/ATTACHMENTS_URL_TTL_SECONDS/);
    expect(() =>
      parseAttachmentsConfig(
        {
          ...full,
          maxBytes: "1000",
          inlineMaxBytes: "2000",
        },
        false,
      ),
    ).toThrow(/ATTACHMENTS_INLINE_MAX_BYTES/);
  });

  // NOTE: fazer-ai/projects#1027.
  test("production without the bucket refuses to boot, naming the four and the way to run without them", () => {
    for (const env of [{}, { endpoint: " ", enabled: "" }]) {
      expect(() => parseAttachmentsConfig(env, true)).toThrow(
        "Attachments need a bucket in production, and ATTACHMENTS_S3_ENDPOINT, ATTACHMENTS_S3_BUCKET, ATTACHMENTS_S3_ACCESS_KEY_ID, ATTACHMENTS_S3_SECRET_ACCESS_KEY are empty. Set all four, or ATTACHMENTS_ENABLED=false",
      );
    }
    expect(parseAttachmentsConfig({ enabled: " false " }, true)).toBeNull();
    expect(parseAttachmentsConfig(full, true)?.bucket).toBe(full.bucket);
  });

  test("ATTACHMENTS_ENABLED that contradicts the bucket, or is neither true nor false, refuses to boot anywhere", () => {
    for (const production of [true, false]) {
      expect(() =>
        parseAttachmentsConfig({ enabled: "false", bucket: "b" }, production),
      ).toThrow("but ATTACHMENTS_S3_BUCKET is set");
      expect(() =>
        parseAttachmentsConfig({ ...full, enabled: "false" }, production),
      ).toThrow("ATTACHMENTS_S3_SECRET_ACCESS_KEY are set");
      expect(() =>
        parseAttachmentsConfig({ enabled: "true" }, production),
      ).toThrow("Attachments need a bucket");
      for (const enabled of ["flase", "0", "TRUE"])
        expect(() =>
          parseAttachmentsConfig({ ...full, enabled }, production),
        ).toThrow("ATTACHMENTS_ENABLED must be");
      expect(
        parseAttachmentsConfig({ ...full, enabled: "true" }, production)
          ?.bucket,
      ).toBe(full.bucket);
    }
  });

  test("a CLI reads its settings with no bucket in production as attachments off", () => {
    expect(attachmentsSettingsFromEnv({ NODE_ENV: "production" })).toBeNull();
  });
});
