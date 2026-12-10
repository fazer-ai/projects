import { afterEach, describe, expect, test } from "bun:test";
import {
  hasPendingPaste,
  resetPastedUploadsForTests,
  settlePastedUploads,
  startPastedUpload,
  subscribePastedUploads,
} from "@/client/lib/pastedUploads";

function deferred() {
  let resolve: (snippets: string[]) => void = () => {};
  const promise = new Promise<string[]>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function settle(resolve: () => void) {
  const notified = new Promise<void>((done) => {
    const off = subscribePastedUploads(() => {
      off();
      done();
    });
  });
  resolve();
  await notified;
}

afterEach(() => resetPastedUploadsForTests());

describe("pasted uploads", () => {
  test("a token copied elsewhere in the draft is replaced at every occurrence", async () => {
    const upload = deferred();
    const token = startPastedUpload("print.png", upload.promise);
    const text = `antes ${token} meio ${token} fim`;
    expect(hasPendingPaste(text)).toBe(true);
    await settle(() => upload.resolve(["![print.png](/a/1)"]));
    const result = settlePastedUploads(text);
    expect(result?.text).toBe(
      "antes ![print.png](/a/1) meio ![print.png](/a/1) fim",
    );
    expect(result?.text).not.toContain("pasting:");
  });

  test("a settled token that turns up later, in another text, still resolves", async () => {
    const upload = deferred();
    const token = startPastedUpload("print.png", upload.promise);
    await settle(() => upload.resolve(["![print.png](/a/1)"]));
    expect(settlePastedUploads(`um ${token}`)?.text).toBe(
      "um ![print.png](/a/1)",
    );
    expect(settlePastedUploads(`dois ${token}`)?.text).toBe(
      "dois ![print.png](/a/1)",
    );
  });

  test("the caret after two copies of one token moves by both replacements", async () => {
    const upload = deferred();
    const token = startPastedUpload("x", upload.promise);
    await settle(() => upload.resolve(["IMG"]));
    const text = `${token}a${token}b`;
    const result = settlePastedUploads(text);
    expect(result?.text).toBe("IMGaIMGb");
    expect(result?.mapPosition(text.length)).toBe("IMGaIMGb".length);
    expect(result?.mapPosition(token.length + 1)).toBe("IMGa".length);
  });
});
