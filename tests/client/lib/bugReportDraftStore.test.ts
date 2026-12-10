import { afterEach, describe, expect, test } from "bun:test";
import {
  clearDraft,
  loadDraft,
  saveDraft,
} from "@/client/lib/bugReportDraftStore";

const DRAFT = {
  description: "x",
  images: [
    {
      id: "a",
      filename: "a.png",
      contentType: "image/png",
      size: 3,
      dataUrl: "data:image/png;base64,YWJj",
    },
  ],
  excluded: ["route"],
  snapshot: null,
};

afterEach(() => localStorage.clear());

describe("bug report draft store", () => {
  // NOTE: an older bundle stored a snapshot of another shape; reading it as the current one would put
  // fields that are not there in front of the panel.
  test("a snapshot of an older shape is dropped, the rest of the draft stays", () => {
    localStorage.setItem(
      "bug-report-draft:1",
      JSON.stringify({
        ...DRAFT,
        snapshot: { route: "/x", appVersion: "1", errors: [], requests: [] },
      }),
    );
    expect(loadDraft("1")).toEqual({ ...DRAFT, snapshot: null });
  });

  test("a draft is kept per account and comes back as it was", () => {
    expect(saveDraft("1", DRAFT).saved).toBe("all");
    expect(loadDraft("1")).toEqual(DRAFT);
    expect(loadDraft("2")).toBeNull();
    clearDraft("1");
    expect(loadDraft("1")).toBeNull();
  });

  test("when the images do not fit, the text and context are still kept", () => {
    const real = globalThis.localStorage;
    const kept = new Map<string, string>();
    const full = {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (value.includes("base64")) throw new Error("QuotaExceededError");
        kept.set(key, value);
      },
      removeItem: (key: string) => kept.delete(key),
    };
    Object.defineProperty(globalThis, "localStorage", {
      value: full,
      configurable: true,
    });
    try {
      expect(saveDraft("1", DRAFT).saved).toBe("text");
      expect(loadDraft("1")).toEqual({ ...DRAFT, images: [] });
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: real,
        configurable: true,
      });
    }
  });

  test("no account, nothing stored; a corrupt entry reads as no draft", () => {
    expect(saveDraft(null, DRAFT).saved).toBe("none");
    localStorage.setItem("bug-report-draft:1", "{not json");
    expect(loadDraft("1")).toBeNull();
  });
});
