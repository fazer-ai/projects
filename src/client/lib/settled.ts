// NOTE: the treaty answers an HTTP error as `{ data: null, error }`, but rejects when the request
// never completes (offline, a body cut while downloading). A screen that only reads `error` would
// then stay loading or busy for good, so the calls of the bug report screens (#524) go through here,
// which turns a rejection into an error with status 0: the same branch as any other failure, retry
// included.
export async function settled<T>(
  call: Promise<T>,
): Promise<T | { data: null; error: { status: 0; value: undefined } }> {
  try {
    return await call;
  } catch {
    return { data: null, error: { status: 0, value: undefined } };
  }
}
