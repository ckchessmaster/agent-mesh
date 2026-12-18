/**
 * Extracts the root cause of a failed `fetch` (e.g. `ECONNREFUSED
 * 127.0.0.1:8080`). Node's fetch reports `fetch failed` as the top-level
 * message and hides the actionable detail in `err.cause`.
 */
export function describeFetchError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const cause =
    err instanceof Error ? (err.cause as Record<string, unknown> | undefined) : undefined;
  if (cause) {
    const code = typeof cause.code === 'string' ? cause.code : '';
    const address = typeof cause.address === 'string' ? cause.address : '';
    const port = typeof cause.port === 'number' ? cause.port : null;
    const endpoint = [address, port !== null ? `:${port}` : ''].filter(Boolean).join('');
    const detail = [code, endpoint].filter(Boolean).join(' ');
    if (detail) {
      return `${message} (${detail})`;
    }
    if (typeof cause.message === 'string' && cause.message.trim()) {
      return `${message} (${cause.message})`;
    }
  }
  return message;
}