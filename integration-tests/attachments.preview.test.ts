import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import config from "@/config";
import { describeIntegration } from "@/tests/utils/integration-db";
import {
  attachmentContent,
  attachmentPreview,
  attachmentText,
  deleteAttachment,
  describeWithBucket,
  gzipBucket,
  uploadFile,
} from "./helpers/attachments";
import { people } from "./helpers/collaboration";
import {
  createProject,
  createTask,
  deleteTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#294. Text, code, markdown, CSV/TSV and JSON reach the viewer through the app's
// own text route (the bucket's CORS takes only PUT): the decoded bytes of a visible attachment, capped,
// as `text/plain; charset=utf-8` with nosniff, never a redirect. Audio and video stream from a link
// signed inline on the bucket's origin, like the PDF.

const MIB = 1024 * 1024;
const encode = (text: string) => new TextEncoder().encode(text);

async function publicTask(headers: Record<string, string>) {
  const project = await createProject(headers, { title: "Operação" });
  return createTask(headers, { title: "Relatório", projectId: project.id });
}

async function privateTask(headers: Record<string, string>) {
  const project = await createProject(headers, {
    title: "Cliente sigiloso",
    isPrivate: true,
  });
  return createTask(headers, { title: "Manual", projectId: project.id });
}

describeWithBucket("text and media previews (#294)", () => {
  describeIntegration("REST", () => {
    beforeAll(snapshotSeedStatuses);
    beforeEach(resetTaskFixtures);
    afterAll(resetTaskFixtures);

    test("criterion 1: a .txt, .ts, .md, .csv and .json are listed with their kind and served as text/plain, nosniff, no-store, never a redirect", async () => {
      const { asGabriel } = await people();
      const task = await publicTask(asGabriel);
      for (const file of [
        { fileName: "notas.txt", contentType: "text/plain", kind: "text" },
        { fileName: "index.ts", contentType: "video/mp2t", kind: "text" },
        { fileName: "leia.md", contentType: "text/markdown", kind: "markdown" },
        { fileName: "dados.csv", contentType: "text/csv", kind: "csv" },
        {
          fileName: "dados.json",
          contentType: "application/json",
          kind: "json",
        },
      ]) {
        const text = `${file.fileName}: olá <script>alert(1)</script> ✓\n`;
        const done = await uploadFile(asGabriel, task.id, {
          fileName: file.fileName,
          contentType: file.contentType,
          bytes: text,
        });
        expect(done.previewKind).toBe(file.kind);
        const res = await attachmentText(asGabriel, done.id);
        expect(res.status).toBe(200);
        expect(res.headers.get("location")).toBeNull();
        expect(res.headers.get("content-type")).toBe(
          "text/plain; charset=utf-8",
        );
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-attachment-size")).toBe(
          String(encode(text).byteLength),
        );
        expect(res.headers.get("x-attachment-truncated")).toBe("0");
        expect(await res.text()).toBe(text);
      }
    });

    test("criterion 2: a text over the 1 MiB cap comes back cut at a character boundary, with its full size and the cut said", async () => {
      const { asGabriel } = await people();
      const task = await publicTask(asGabriel);
      // NOTE: three-byte characters, so 1 MiB lands inside one.
      const text = "€".repeat(Math.ceil((1.5 * MIB) / 3));
      const bytes = encode(text);
      const done = await uploadFile(asGabriel, task.id, {
        fileName: "grande.txt",
        contentType: "text/plain",
        bytes,
      });
      const res = await attachmentText(asGabriel, done.id);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-attachment-truncated")).toBe("1");
      expect(res.headers.get("x-attachment-size")).toBe(
        String(bytes.byteLength),
      );
      const body = new Uint8Array(await res.arrayBuffer());
      expect(body.byteLength).toBeLessThanOrEqual(MIB);
      expect(body.byteLength).toBeGreaterThan(MIB - 4);
      expect(res.headers.get("x-attachment-shown")).toBe(
        String(body.byteLength),
      );
      const shown = new TextDecoder("utf-8", { fatal: true }).decode(body);
      expect(text.startsWith(shown)).toBe(true);
      // NOTE: the download is the whole file.
      const download = await attachmentContent(
        asGabriel,
        done.id,
        "?download=1",
      );
      expect(download.status).toBe(302);
      const whole = await Bun.fetch(download.headers.get("location") ?? "");
      expect((await whole.arrayBuffer()).byteLength).toBe(bytes.byteLength);
    });

    test("criterion 3: a file that is not valid UTF-8 (Latin-1, binary) is refused with 422, so the viewer shows the no-preview panel", async () => {
      const { asGabriel } = await people();
      const task = await publicTask(asGabriel);
      for (const bytes of [
        new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]),
        new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]),
      ]) {
        const done = await uploadFile(asGabriel, task.id, {
          fileName: "antigo.txt",
          contentType: "text/plain",
          bytes,
        });
        const res = await attachmentText(asGabriel, done.id);
        expect(res.status).toBe(422);
        expect(((await res.json()) as { error: string }).error).toBeTruthy();
      }
    });

    test("criterion 6: the text route refuses HTML, SVG, images, PDFs, office files and audio, and HTML and SVG still download only", async () => {
      const { asGabriel } = await people();
      const task = await publicTask(asGabriel);
      for (const file of [
        { fileName: "pagina.html", contentType: "text/html" },
        { fileName: "pagina.txt", contentType: "text/html" },
        { fileName: "logo.svg", contentType: "image/svg+xml" },
        { fileName: "logo.svg", contentType: "text/plain" },
        { fileName: "foto.png", contentType: "image/png" },
        { fileName: "doc.pdf", contentType: "application/pdf" },
        { fileName: "a.docx", contentType: "application/octet-stream" },
        { fileName: "voz.mp3", contentType: "audio/mpeg" },
      ]) {
        const done = await uploadFile(asGabriel, task.id, {
          ...file,
          bytes: "<script>alert(1)</script>",
        });
        expect((await attachmentText(asGabriel, done.id)).status).toBe(422);
        if (/html|svg/.test(file.fileName)) {
          expect(done.previewKind).toBeNull();
          const res = await attachmentContent(asGabriel, done.id);
          const served = await Bun.fetch(res.headers.get("location") ?? "");
          expect(
            (served.headers.get("content-disposition") ?? "").startsWith(
              "attachment",
            ),
          ).toBe(true);
          expect((await attachmentPreview(asGabriel, done.id)).status).toBe(
            422,
          );
        }
      }
    });

    test("criterion 4: an .mp3 and an .mp4 get a link signed inline with their media type on the bucket's origin, and the content route keeps them attachments", async () => {
      const { asGabriel } = await people();
      const task = await publicTask(asGabriel);
      for (const file of [
        { fileName: "reuniao.mp3", contentType: "audio/mpeg", kind: "audio" },
        { fileName: "demo.mp4", contentType: "video/mp4", kind: "video" },
        {
          fileName: "tela.mov",
          contentType: "application/octet-stream",
          kind: "video",
          served: "video/quicktime",
        },
      ]) {
        const done = await uploadFile(asGabriel, task.id, {
          fileName: file.fileName,
          contentType: file.contentType,
          bytes: new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]),
        });
        expect(done.previewKind).toBe(file.kind);
        const res = await attachmentPreview(asGabriel, done.id);
        expect(res.status).toBe(200);
        const link = (await res.json()) as { url: string; expiresAt: string };
        expect(new URL(link.url).origin).toBe(
          new URL(config.attachments?.endpoint ?? "").origin,
        );
        const served = await Bun.fetch(link.url);
        expect(served.headers.get("content-type")).toBe(
          file.served ?? file.contentType,
        );
        expect(
          (served.headers.get("content-disposition") ?? "").startsWith(
            "inline",
          ),
        ).toBe(true);
        const viaApp = await attachmentContent(asGabriel, done.id);
        const fromApp = await Bun.fetch(viaApp.headers.get("location") ?? "");
        expect(
          (fromApp.headers.get("content-disposition") ?? "").startsWith(
            "attachment",
          ),
        ).toBe(true);
      }
    });

    test("criterion 5: someone who cannot see the task gets the content route's own 404 on the text route and the media link; so does a trashed task and a removed file", async () => {
      const { asGabriel, asLucas } = await people();
      const task = await privateTask(asGabriel);
      const text = await uploadFile(asGabriel, task.id, {
        fileName: "notas.txt",
        contentType: "text/plain",
        bytes: "segredo",
      });
      const audio = await uploadFile(asGabriel, task.id, {
        fileName: "voz.mp3",
        contentType: "audio/mpeg",
        bytes: new Uint8Array([1, 2, 3]),
      });
      const notFound = await (await attachmentContent(asLucas, text.id)).json();
      for (const res of [
        await attachmentText(asLucas, text.id),
        await attachmentPreview(asLucas, audio.id),
        await attachmentText(asLucas, "999999"),
      ]) {
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual(notFound);
      }
      const removed = await uploadFile(asGabriel, task.id, {
        fileName: "outro.txt",
        contentType: "text/plain",
        bytes: "x",
      });
      expect((await deleteAttachment(asGabriel, removed.id)).status).toBe(200);
      expect((await attachmentText(asGabriel, removed.id)).status).toBe(404);
      expect((await deleteTask(asGabriel, task.id)).status).toBe(200);
      expect((await attachmentText(asGabriel, text.id)).status).toBe(404);
      expect((await attachmentPreview(asGabriel, audio.id)).status).toBe(404);
    });

    test("behind a storage that gzips, the text route returns the stored text, not the compressed bytes (#292)", async () => {
      const { asGabriel } = await people();
      const task = await publicTask(asGabriel);
      const edge = await gzipBucket();
      try {
        const text = `id,nome\n${Array.from({ length: 2000 }, (_, i) => `${i},item ${i}`).join("\n")}`;
        const done = await uploadFile(asGabriel, task.id, {
          fileName: "planilha.csv",
          contentType: "text/csv",
          bytes: text,
        });
        const res = await attachmentText(asGabriel, done.id);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(text);
        expect(edge.compressed()).toBeGreaterThan(0);
      } finally {
        await edge.stop();
      }
    });
  });
});
