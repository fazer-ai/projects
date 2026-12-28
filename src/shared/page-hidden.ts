// NOTE: fazer-ai/projects#1548. What a page nobody is looking at says on its requests: a read of
// `/auth/me` that carries it (the offline queue, a socket's reconnect) answers as always and does not
// extend the session.
export const PAGE_HIDDEN_HEADER = "X-Page-Hidden";
