import { AsyncLocalStorage } from "node:async_hooks";
import { Elysia } from "elysia";

// NOTE: which request the code is serving, for the error service (docs/error-reporting.md): a handler that
// catches the failure and answers 500 itself reports it from a place that knows neither. `route` is the path
// as registered to the router, never the address requested, and is empty until one matches.
interface ServedRequest {
  route: string;
  method: string;
  answered: boolean;
}
const scope = new AsyncLocalStorage<ServedRequest>();

// NOTE: a timer or a promise the request left behind still runs in its scope, and is no part of it once the
// answer is out.
export function currentRequest() {
  const request = scope.getStore();
  return request?.answered ? undefined : request;
}

// NOTE: for work a request starts and does not wait for, which can fail before the answer is out.
export const outOfRequest = <T>(work: () => T): T => scope.exit(work);

export const requestScope = new Elysia({ name: "request-scope" })
  .wrap((handle) => (...args: unknown[]) => {
    const { method } = args[0] as Request;
    const request: ServedRequest = { route: "", method, answered: false };
    const answered = () => {
      request.answered = true;
    };
    return scope.run(request, () => {
      const answer = handle(...args);
      Promise.resolve(answer).then(answered, answered);
      return answer;
    });
  })
  .onTransform({ as: "global" }, ({ route }) => {
    const request = scope.getStore();
    if (request) request.route = route;
  });
