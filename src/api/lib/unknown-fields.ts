import { ParseError } from "elysia";

// NOTE: #1103. A route's `transform` that answers 400 to a field its body schema does not name. Elysia
// strips such a field, so a server from before it (a rolling deploy) would save the rest and drop it in
// silence.
export function refuseUnknownFields(...fields: string[]) {
  return ({ body }: { body: unknown }) => {
    if (
      typeof body === "object" &&
      body !== null &&
      !Array.isArray(body) &&
      Object.keys(body).some((key) => !fields.includes(key))
    )
      throw new ParseError();
  };
}
