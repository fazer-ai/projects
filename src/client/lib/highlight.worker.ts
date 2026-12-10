/// <reference lib="webworker" />
import { answerHighlight } from "@/client/lib/highlight";
import type { HighlightRequest } from "@/client/lib/highlightWorker";

// NOTE: fazer-ai/projects#304. The highlighter's thread: highlight.js runs here and never on the page's,
// because a grammar's regex can take seconds over text every count-based bound accepts (C# over lines
// of short words, INI over `a.a.a.`), and nothing interrupts a regex that is already running. The page
// sends one request at a time and terminates this worker when the answer does not come within the
// deadline (`highlightWorker.ts`). build.ts bundles this file on its own (`highlight-worker-<hash>.js`).
declare const self: DedicatedWorkerGlobalScope;

self.onmessage = (event: MessageEvent<HighlightRequest>) => {
  self.postMessage(answerHighlight(event.data));
};

// NOTE: said once, after the module (and highlight.js in it) has loaded: the page starts a request's
// deadline from here, so the time to download and start this script never counts against it.
self.postMessage({ ready: true });
