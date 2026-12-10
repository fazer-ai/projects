/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { SavedViewsProvider } from "@/client/contexts/SavedViewsContext";
import {
  reportNetworkFailure,
  reportResponse,
} from "@/client/lib/connectivity";
import { installFakeApi } from "../utils/fakeApi";

// NOTE: Codex r12 on #437. The saved views may be the offline copy: they are reread when the
// connection comes back, like the live views.
describe("SavedViewsProvider", () => {
  let restore: (() => void) | null = null;
  afterEach(() => {
    cleanup();
    restore?.();
    restore = null;
  });

  test("rereads the list when requests get through again", async () => {
    let reads = 0;
    restore = installFakeApi({
      "GET /api/v1/saved-views": () => {
        reads += 1;
        return { data: [] };
      },
    }).restore;
    render(
      <SavedViewsProvider>
        <p>views</p>
      </SavedViewsProvider>,
    );
    await waitFor(() => expect(reads).toBe(1));
    act(() => {
      reportNetworkFailure();
      reportResponse();
    });
    await waitFor(() => expect(reads).toBe(2));
  });
});
