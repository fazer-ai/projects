import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import {
  type Attachment,
  attachmentContent,
  beginUpload,
  bucket,
  completeUpload,
  describeWithBucket,
  gzipBucket,
  putTo,
  sha256Hex,
  type Upload,
  uploadFile,
  uploadKeyOf,
} from "./helpers/attachments";
import { people } from "./helpers/collaboration";
import { toolData } from "./helpers/mcp";
import { createKeyByCookie, sessionCookieFor } from "./helpers/principals";
import {
  createProject,
  createTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#292. R2's S3 endpoint sits behind Cloudflare's edge, which gzips compressible
// types when the request accepts it: a HEAD then answers `content-encoding: gzip` and no
// `content-length`, Bun's `stat()` read a size of 0, and complete refused every text, JSON, CSV or SVG
// file as a mismatch. These run the whole upload against a stand-in that compresses the same way.

const FILES = [
  {
    fileName: "notas.md",
    contentType: "text/markdown",
    text: `# Notas\n\n${"Uma linha de markdown que se repete. ".repeat(300)}`,
  },
  {
    fileName: "log.txt",
    contentType: "text/plain",
    text: "linha de log\n".repeat(800),
  },
  {
    fileName: "dados.json",
    contentType: "application/json",
    text: JSON.stringify(
      Array.from({ length: 300 }, (_, i) => ({ id: i, nome: `item ${i}` })),
    ),
  },
  {
    fileName: "planilha.csv",
    contentType: "text/csv",
    text: `id,nome\n${Array.from({ length: 500 }, (_, i) => `${i},item ${i}`).join("\n")}`,
  },
  {
    fileName: "logo.svg",
    contentType: "image/svg+xml",
    text: `<svg xmlns="http://www.w3.org/2000/svg">${'<rect width="1" height="1"/>'.repeat(300)}</svg>`,
  },
];

async function publicTask(headers: Record<string, string>) {
  const project = await createProject(headers, { title: "Operação" });
  return createTask(headers, { title: "Relatório", projectId: project.id });
}

describeWithBucket("uploads behind a storage that gzips (#292)", () => {
  describeIntegration("REST and MCP", () => {
    beforeAll(snapshotSeedStatuses);
    beforeEach(resetTaskFixtures);
    afterAll(resetTaskFixtures);

    test("criterion 1 and 3: a .md, .txt, .json, .csv and .svg complete with their declared type, and download as the original bytes", async () => {
      const { asGabriel } = await people();
      const task = await publicTask(asGabriel);
      const edge = await gzipBucket();
      try {
        for (const file of FILES) {
          const bytes = new TextEncoder().encode(file.text);
          const done = await uploadFile(asGabriel, task.id, {
            fileName: file.fileName,
            contentType: file.contentType,
            bytes,
          });
          expect(done.status).toBe("READY");
          expect(done.contentType).toBe(file.contentType);
          expect(done.size).toBe(bytes.byteLength);
          expect(done.sha256).toBe(sha256Hex(bytes));

          const res = await attachmentContent(asGabriel, done.id);
          expect(res.status).toBe(302);
          const served = await Bun.fetch(res.headers.get("location") ?? "");
          expect(served.status).toBe(200);
          expect(new Uint8Array(await served.arrayBuffer())).toEqual(bytes);
        }
        // NOTE: the stand-in did compress what it was asked for, the download at least.
        expect(edge.compressed()).toBeGreaterThan(0);
      } finally {
        await edge.stop();
      }
    });

    test("criterion 1: an agent's begin, PUT and complete of a markdown file, through MCP", async () => {
      const { gabriel, asGabriel } = await people();
      const task = await publicTask(asGabriel);
      const token = (
        await createKeyByCookie(await sessionCookieFor(gabriel), {
          name: "claude",
          scopes: ["read", "write"],
        })
      ).token;
      const bytes = new TextEncoder().encode(FILES[0]?.text ?? "");
      const edge = await gzipBucket();
      try {
        const begun = await toolData<{
          created: Attachment;
          upload: Upload & { curl: string };
        }>(token, "attachment_upload_begin", {
          taskId: task.id,
          fileName: "notas.md",
          contentType: "text/markdown",
          size: bytes.byteLength,
        });
        expect((await putTo(begun.upload, bytes)).status).toBe(200);
        const done = await toolData<{ attachment: Attachment }>(
          token,
          "attachment_upload_complete",
          { attachmentId: begun.created.id },
        );
        expect(done.attachment.status).toBe("READY");
        expect(done.attachment.contentType).toBe("text/markdown");
        expect(done.attachment.size).toBe(bytes.byteLength);
        expect(done.attachment.sha256).toBe(sha256Hex(bytes));
      } finally {
        await edge.stop();
      }
    });

    test("criterion 2: a size or a hash that really differs is still refused, even from an edge that gzips a request asking for identity", async () => {
      const { asGabriel } = await people();
      const task = await publicTask(asGabriel);
      for (const ignoreIdentity of [false, true]) {
        const edge = await gzipBucket({ ignoreIdentity });
        try {
          const text = "texto que vai ser enviado\n".repeat(100);
          const bytes = new TextEncoder().encode(text);

          // NOTE: declared one size, the bucket holds another (written past the presigned PUT, which
          // binds the length).
          const sized = await okJson<{
            attachment: Attachment;
            upload: Upload;
          }>(
            await beginUpload(asGabriel, task.id, {
              fileName: "a.txt",
              contentType: "text/plain",
              size: bytes.byteLength,
            }),
            201,
          );
          await bucket.write(
            await uploadKeyOf(sized.attachment.id),
            `${text}mais`,
            { type: "text/plain" },
          );
          const readsBefore = edge.reads();
          const tooLong = await completeUpload(asGabriel, sized.attachment.id);
          expect(tooLong.status).toBe(422);
          expect(((await tooLong.json()) as { error: string }).error).toMatch(
            /does not match|não confere/i,
          );
          // NOTE: an edge that answers `identity` with the real length lets the HEAD refuse a wrong
          // size before any byte is read; one that compresses anyway leaves it to the read.
          if (!ignoreIdentity) expect(edge.reads()).toBe(readsBefore);

          // NOTE: same length, declared hash of other bytes.
          const hashed = await okJson<{
            attachment: Attachment;
            upload: Upload;
          }>(
            await beginUpload(asGabriel, task.id, {
              fileName: "b.txt",
              contentType: "text/plain",
              size: bytes.byteLength,
              sha256: sha256Hex(text.replace("texto", "TEXTO")),
            }),
            201,
          );
          expect((await putTo(hashed.upload, bytes)).status).toBe(200);
          const wrongHash = await completeUpload(
            asGabriel,
            hashed.attachment.id,
          );
          expect(wrongHash.status).toBe(422);

          // NOTE: and the right file still completes on this edge.
          const right = await uploadFile(asGabriel, task.id, {
            fileName: "c.txt",
            contentType: "text/plain",
            bytes,
          });
          expect(right.status).toBe("READY");
          expect(right.size).toBe(bytes.byteLength);
        } finally {
          await edge.stop();
        }
      }
    });
  });
});
