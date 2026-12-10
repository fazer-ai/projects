import Elysia from "elysia";
import { enterLiveOrigin, LIVE_ORIGIN_HEADER } from "@/api/lib/live-origin";

export const liveOriginMiddleware = new Elysia({
  name: "live-origin",
}).onRequest(({ request }) => {
  enterLiveOrigin(request.headers.get(LIVE_ORIGIN_HEADER));
});
