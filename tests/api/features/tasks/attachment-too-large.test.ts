import { describe, expect, test } from "bun:test";
import { AttachmentTooLargeError } from "@/api/features/attachments/attachments.service";
import { tasksRefusal } from "@/api/features/tasks/tasks/tasks.http";
import { inLocale } from "@/api/lib/i18n";

// NOTE: fazer-ai/projects#318. The API's refusal of a file over the limit writes the limit like the
// screen does: in the caller's language, and never as "1000 KB" (powers of 1000 since #800).

const MiB = 1_000_000;

describe("the refusal of a file over the limit", () => {
  test("the limit follows the caller's language", () => {
    expect(
      inLocale("pt-BR", () =>
        tasksRefusal(new AttachmentTooLargeError(1.5 * MiB, "upload")),
      ),
    ).toEqual({
      status: 413,
      error: "O arquivo passa do limite de 1,5 MB por anexo",
    });
    expect(
      inLocale("en", () =>
        tasksRefusal(new AttachmentTooLargeError(1.5 * MiB, "upload")),
      ),
    ).toEqual({
      status: 413,
      error: "The file is over the 1.5 MB limit per attachment",
    });
  });

  test("a limit under a MiB is not written as a fraction of a MB, and one just under is MB", () => {
    expect(
      inLocale("en", () =>
        tasksRefusal(new AttachmentTooLargeError(512_000, "inline")),
      )?.error,
    ).toContain("Over the 512 KB limit of attachment_upload");
    expect(
      inLocale("pt-BR", () =>
        tasksRefusal(new AttachmentTooLargeError(MiB - 1, "upload")),
      )?.error,
    ).toBe("O arquivo passa do limite de 1,0 MB por anexo");
  });
});
