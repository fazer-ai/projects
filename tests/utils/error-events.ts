import {
  closeErrorReporting,
  initErrorReporting,
} from "@/api/lib/error-reporting";
import { scrubErrorEvent } from "@/api/lib/error-scrub";

export interface SentEvent {
  tags?: Record<string, string>;
  exception?: {
    values?: { type?: string; value?: string; stacktrace?: unknown }[];
  };
}

// NOTE: error reporting on in this process, with the events kept here as they would leave and nothing
// sent. `stop` waits for the ones on their way and turns it off, which every test must do: it is
// process-wide.
export async function collectErrorEvents() {
  const events: SentEvent[] = [];
  await initErrorReporting({
    dsn: "http://pubkey@127.0.0.1:9/1",
    sendClientReports: false,
    beforeSend: (event) => {
      events.push(scrubErrorEvent(event) as SentEvent);
      return null;
    },
  });
  return {
    async stop() {
      await closeErrorReporting();
      return events;
    },
  };
}

export async function eventsOf(work: () => Promise<unknown>) {
  const collected = await collectErrorEvents();
  try {
    await work();
  } finally {
    // NOTE: also when `work` throws, or reporting stays on for the next file.
    await collected.stop();
  }
  return collected.stop();
}
