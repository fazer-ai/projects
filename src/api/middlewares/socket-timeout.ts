import Elysia from "elysia";

// NOTE: fazer-ai/projects#1052. The server closes a socket that stays quiet for 30 s (Elysia's
// default), while a request on a busy pool may wait up to 60 s for a connection for each lone
// operation (`LONE_OPERATION_LIMITS`, src/api/lib/prisma.ts), so its caller lost the connection
// instead of getting an answer. Room for two such waits, the sign-in's and the route's own.
export const API_SOCKET_TIMEOUT_SECONDS = 120;

// NOTE: only a request with no body: Bun (measured on 1.4.5) stops the clock once a body arrived, and
// a timeout set here would start it again. Told by the headers: reading `request.body` this early
// turns it into a stream, and the MCP route then answers 400 to a valid call.
function bringsBody(headers: Headers): boolean {
  return (
    headers.has("transfer-encoding") ||
    Number(headers.get("content-length") ?? 0) > 0
  );
}

export const socketTimeoutMiddleware = new Elysia({
  name: "socket-timeout",
}).onRequest(({ request, server }) => {
  if (bringsBody(request.headers)) return;
  if (!new URL(request.url).pathname.startsWith("/api/")) return;
  server?.timeout(request, API_SOCKET_TIMEOUT_SECONDS);
});
