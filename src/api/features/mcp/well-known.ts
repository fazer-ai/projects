import { Elysia } from "elysia";
import {
  authServerMetadata,
  MCP_PATH,
  originOf,
  protectedResourceMetadata,
  REST_PATH,
} from "./oauth/metadata";

// NOTE: OAuth discovery at the ISSUER ROOT (fazer-ai/projects#190), mounted by src/app.ts on the
// root app ahead of the SPA catch-all. RFC 9728 puts the protected-resource document at the
// well-known path WITH the resource's path appended (/.well-known/oauth-protected-resource/api/mcp);
// clients that do not read the 401's pointer try that first and then the bare one, so both answer.
// Each answers as the origin it was asked on (fazer-ai/projects#847, `originOf`).
// Not under /api, so the OpenAPI document (generated from the API instance) does not list them.
export const wellKnownRoutes = new Elysia({ prefix: "/.well-known" })
  .get("/oauth-authorization-server", ({ request }) =>
    authServerMetadata(originOf(request)),
  )
  .get("/oauth-protected-resource", ({ request }) =>
    protectedResourceMetadata("MCP", originOf(request)),
  )
  .get(`/oauth-protected-resource${MCP_PATH}`, ({ request }) =>
    protectedResourceMetadata("MCP", originOf(request)),
  )
  // NOTE: The REST API as a resource of its own (fazer-ai/projects#455); a 401 from /api/v1 points
  // here. The bare path above stays the MCP's, which is what clients that never read a pointer
  // were already reaching.
  .get(`/oauth-protected-resource${REST_PATH}`, ({ request }) =>
    protectedResourceMetadata("REST", originOf(request)),
  );
