/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { uploadAttachment } from "@/client/lib/attachments";
import { STORAGE_CHANGED_EVENT } from "@/client/lib/storageChanged";
import { installFakeApi, reply } from "../utils/fakeApi";

let restore: () => void = () => {};
afterEach(() => restore());

// NOTE: fazer-ai/projects#843. The banner rereads the use on this event.
test("a file sent, and one refused, each say the storage changed once the answer is in", async () => {
  let said = 0;
  const count = () => {
    said += 1;
  };
  window.addEventListener(STORAGE_CHANGED_EVENT, count);
  let refuse = false;
  const api = installFakeApi({
    "POST /api/v1/tasks/:id/attachments": () => {
      expect(said).toBe(refuse ? 1 : 0);
      return refuse
        ? reply(413, { error: "No room", code: "storage_quota" })
        : { attachment: { id: "7", taskId: "1" }, upload: null };
    },
  });
  restore = () => {
    api.restore();
    window.removeEventListener(STORAGE_CHANGED_EVENT, count);
  };
  const file = new File(["nota"], "nota.txt");
  await uploadAttachment("1", file);
  expect(said).toBe(1);
  refuse = true;
  await expect(uploadAttachment("1", file)).rejects.toThrow();
  expect(said).toBe(2);
});
