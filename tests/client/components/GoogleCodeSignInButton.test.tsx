/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type {
  GoogleCodeClientError,
  GoogleCodeResponse,
} from "@/client/lib/google";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: "en" },
  }),
});

const { GoogleCodeSignInButton } = await import(
  "@/client/components/GoogleCodeSignInButton"
);

interface CodeClientConfig {
  client_id: string;
  scope: string;
  ux_mode: string;
  callback: (response: GoogleCodeResponse) => void;
  error_callback?: (error: GoogleCodeClientError) => void;
}

// NOTE: fazer-ai/projects#239. GSI itself never loads under happy-dom, so `window.google` stands in
// for it: the button must build the code client in popup mode with the sign-in's scope, open it only
// on a click, and hand back the code or the failure.
describe("GoogleCodeSignInButton", () => {
  let config: CodeClientConfig | null;
  const requestCode = mock(() => {});

  beforeEach(() => {
    config = null;
    requestCode.mockClear();
    (window as unknown as { google: unknown }).google = {
      accounts: {
        id: {},
        oauth2: {
          initCodeClient: (built: CodeClientConfig) => {
            config = built;
            return { requestCode };
          },
        },
      },
    };
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { google?: unknown }).google;
  });

  const button = () =>
    screen.getByRole("button", { name: "Continue with Google" });

  test("builds a popup code client for openid email profile and opens it on click", async () => {
    render(<GoogleCodeSignInButton clientId="client.apps" onCode={() => {}} />);

    await waitFor(() => expect(button()).not.toBeDisabled());
    expect(config).toMatchObject({
      client_id: "client.apps",
      scope: "openid email profile",
      ux_mode: "popup",
      include_granted_scopes: false,
      select_account: true,
    });
    expect(requestCode).not.toHaveBeenCalled();

    fireEvent.click(button());

    expect(requestCode).toHaveBeenCalledTimes(1);
  });

  test("the code from the popup goes to onCode; an error response and a failed popup go to onError", async () => {
    const onCode = mock((_code: string) => {});
    const onError = mock((_error: unknown) => {});
    render(
      <GoogleCodeSignInButton
        clientId="client.apps"
        onCode={onCode}
        onError={onError}
      />,
    );
    await waitFor(() => expect(config).not.toBeNull());

    act(() => {
      config?.callback({ code: "4/code" });
    });
    expect(onCode).toHaveBeenCalledWith("4/code");

    act(() => {
      config?.callback({ error: "access_denied" });
      config?.error_callback?.({ type: "popup_failed_to_open" });
    });
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onCode).toHaveBeenCalledTimes(1);
  });

  test("closing the popup is not reported as a failure", async () => {
    const onError = mock((_error: unknown) => {});
    render(
      <GoogleCodeSignInButton
        clientId="client.apps"
        onCode={() => {}}
        onError={onError}
      />,
    );
    await waitFor(() => expect(config).not.toBeNull());

    act(() => {
      config?.error_callback?.({ type: "popup_closed" });
    });

    expect(onError).not.toHaveBeenCalled();
  });

  // NOTE: fazer-ai/projects#1063. The popup outlives the button when the person leaves the page or
  // signs in another way, so a code or an error that arrives after the unmount is dropped.
  test("a result that arrives after the button unmounted is dropped", async () => {
    const onCode = mock((_code: string) => {});
    const onError = mock((_error: unknown) => {});
    const { unmount } = render(
      <GoogleCodeSignInButton
        clientId="client.apps"
        onCode={onCode}
        onError={onError}
      />,
    );
    await waitFor(() => expect(config).not.toBeNull());
    unmount();

    config?.callback({ code: "4/late" });
    config?.error_callback?.({ type: "popup_failed_to_open" });

    expect(onCode).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  // NOTE: fazer-ai/projects#1063. On /setup without passwords this button is the only way in, and a
  // reload would lose the setup token the page already took off the URL.
  test("a client that could not be built leaves the button as a retry", async () => {
    const google = (
      window as unknown as {
        google: { accounts: { oauth2?: unknown } };
      }
    ).google;
    const oauth2 = google.accounts.oauth2;
    delete google.accounts.oauth2;
    const onError = mock((_error: unknown) => {});
    render(
      <GoogleCodeSignInButton
        clientId="client.apps"
        onCode={() => {}}
        onError={onError}
      />,
    );

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(button()).not.toBeDisabled();
    expect(config).toBeNull();

    google.accounts.oauth2 = oauth2;
    fireEvent.click(button());
    await waitFor(() => expect(config).not.toBeNull());
    expect(requestCode).not.toHaveBeenCalled();

    fireEvent.click(button());
    expect(requestCode).toHaveBeenCalledTimes(1);
  });

  test("stays disabled while a sign-in is pending", async () => {
    render(
      <GoogleCodeSignInButton
        clientId="client.apps"
        onCode={() => {}}
        disabled
      />,
    );
    await waitFor(() => expect(config).not.toBeNull());

    expect(button()).toBeDisabled();
  });
});
