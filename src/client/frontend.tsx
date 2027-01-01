import { createRoot } from "react-dom/client";
import { App } from "@/client/App";
import { installCollabEmbed } from "@/client/lib/collab-embed";
import { watchErrors } from "@/client/lib/errorReporting";
import { initPwa } from "@/client/lib/pwa";
import {
  installRecentErrorCapture,
  recordException,
} from "@/client/lib/recentActivity";

watchErrors();
// NOTE: fazer-ai/projects#654 (Codex r1 on #1015). The recent errors a bug report may carry are kept
// in this tab only, and only what the person chooses to send leaves it: the listeners go in at boot,
// before anything can throw, whether or not the deployment has bug reports on.
installRecentErrorCapture();
initPwa({ serviceWorker: process.env.NODE_ENV === "production" });
// NOTE: framed by fazer.ai collab, its ⌘ shortcuts are forwarded to it (collab-embed.ts).
installCollabEmbed(window, window.parent);

function start() {
  // biome-ignore lint/style/noNonNullAssertion: Entry point always exists.
  const root = createRoot(document.getElementById("root")!, {
    // NOTE: what an error boundary catches never reaches the window's error event; the bug report
    // panel offers it among the recent errors (#550). Logged as React does by default.
    onCaughtError: (error, info) => {
      recordException(error);
      console.error(error, info.componentStack);
    },
  });
  root.render(<App />);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", start);
} else {
  start();
}
