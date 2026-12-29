/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { OfflineBanner } from "@/client/components/OfflineBanner";
import { ThemeProvider } from "@/client/contexts/ThemeContext";
import {
  reportNetworkFailure,
  resetConnectivityForTests,
} from "@/client/lib/connectivity";

afterEach(() => {
  cleanup();
  resetConnectivityForTests();
});

describe("the offline banner", () => {
  // NOTE: fazer-ai/projects#1559. It said nothing would be saved, right above the count of the changes
  // waiting to be sent.
  test("says that only some changes cannot be saved, since the queue takes the others", () => {
    render(
      <ThemeProvider>
        <OfflineBanner />
      </ThemeProvider>,
    );
    expect(screen.queryByText(/No connection/)).toBeNull();
    act(() => reportNetworkFailure());
    expect(
      screen.getByText(
        "No connection. Some changes can't be saved until it comes back.",
      ),
    ).toBeInTheDocument();
  });
});
