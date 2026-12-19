const GSI_SCRIPT_SRC = "https://accounts.google.com/gsi/client";

export interface GoogleCredentialResponse {
  credential: string;
  select_by: string;
  clientId?: string;
}

interface GoogleIdConfiguration {
  client_id: string;
  callback: (response: GoogleCredentialResponse) => void;
  auto_select?: boolean;
  cancel_on_tap_outside?: boolean;
  use_fedcm_for_prompt?: boolean;
}

interface GsiButtonConfiguration {
  type?: "standard" | "icon";
  theme?: "outline" | "filled_blue" | "filled_black";
  size?: "large" | "medium" | "small";
  text?: "signin_with" | "signup_with" | "continue_with" | "signin";
  shape?: "rectangular" | "pill" | "circle" | "square";
  logo_alignment?: "left" | "center";
  width?: number;
  locale?: string;
}

interface GoogleAccountsId {
  initialize: (config: GoogleIdConfiguration) => void;
  prompt: () => void;
  renderButton: (parent: HTMLElement, options: GsiButtonConfiguration) => void;
  disableAutoSelect: () => void;
  cancel: () => void;
}

// NOTE: The authorization code client (fazer-ai/projects#239), from the same GSI script. Popup mode:
// Google hands the code to `callback` through the popup, with no redirect URI.
export interface GoogleCodeResponse {
  code?: string;
  error?: string;
  error_description?: string;
}

export interface GoogleCodeClientError {
  type: "popup_failed_to_open" | "popup_closed" | "unknown";
}

interface GoogleCodeClientConfig {
  client_id: string;
  scope: string;
  ux_mode: "popup";
  include_granted_scopes?: boolean;
  select_account?: boolean;
  callback: (response: GoogleCodeResponse) => void;
  error_callback?: (error: GoogleCodeClientError) => void;
}

export interface GoogleCodeClient {
  requestCode: () => void;
}

interface GoogleAccountsOauth2 {
  initCodeClient: (config: GoogleCodeClientConfig) => GoogleCodeClient;
}

declare global {
  interface Window {
    google?: {
      accounts: {
        id: GoogleAccountsId;
        oauth2?: GoogleAccountsOauth2;
      };
    };
  }
}

// NOTE: The scope of the ID-token button, so the code flow asks the person for nothing more.
export const GOOGLE_CODE_SCOPE = "openid email profile";

export async function loadGsiCodeClient(
  config: GoogleCodeClientConfig,
): Promise<GoogleCodeClient> {
  await loadGsiScript();
  const oauth2 = window.google?.accounts?.oauth2;
  if (!oauth2) {
    throw new Error("GSI script loaded without the OAuth 2.0 code client");
  }
  return oauth2.initCodeClient(config);
}

const SCRIPT_LOAD_TIMEOUT_MS = 10_000;

let loadPromise: Promise<GoogleAccountsId> | null = null;

export function loadGsiScript(): Promise<GoogleAccountsId> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("GSI can only load in the browser"));
  }
  if (window.google?.accounts?.id) {
    return Promise.resolve(window.google.accounts.id);
  }
  if (loadPromise) return loadPromise;

  // NOTE: fazer-ai/projects#1063. A tag can fail while it is being appended (a refused load), before
  // the promise is stored, and a failed load must never stay cached for the button's retry.
  let failed = false;
  const pending = new Promise<GoogleAccountsId>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${GSI_SCRIPT_SRC}"]`,
    );
    const script = existing ?? document.createElement("script");
    script.src = GSI_SCRIPT_SRC;
    script.async = true;
    script.defer = true;

    let timeoutId: number | undefined;

    const finishWithSuccess = (id: GoogleAccountsId) => {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      resolve(id);
    };

    const finishWithError = (err: Error) => {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      failed = true;
      loadPromise = null;
      // NOTE: fazer-ai/projects#1063. A tag that failed never fires again, so the next load (the
      // button's retry) appends a fresh one instead of waiting on it.
      script.remove();
      reject(err);
    };

    const onLoad = () => {
      const id = window.google?.accounts?.id;
      if (id) {
        finishWithSuccess(id);
      } else {
        finishWithError(
          new Error("GSI script loaded but window.google is undefined"),
        );
      }
    };

    const onError = () => {
      finishWithError(
        new Error("Failed to load Google Identity Services script"),
      );
    };

    script.addEventListener("load", onLoad, { once: true });
    script.addEventListener("error", onError, { once: true });

    // NOTE: When reusing a pre-existing script tag, load/error events may have
    // already fired before our listeners attached. Settle synchronously if the
    // SDK is already available.
    if (existing && window.google?.accounts?.id) {
      finishWithSuccess(window.google.accounts.id);
      return;
    }

    // NOTE: Safety net so a hung/blocked load doesn't leave the promise pending forever.
    timeoutId = window.setTimeout(() => {
      const id = window.google?.accounts?.id;
      if (id) {
        finishWithSuccess(id);
      } else {
        finishWithError(
          new Error("Timed out loading Google Identity Services script"),
        );
      }
    }, SCRIPT_LOAD_TIMEOUT_MS);

    if (!existing) document.head.appendChild(script);
  });
  loadPromise = failed ? null : pending;

  return pending;
}
