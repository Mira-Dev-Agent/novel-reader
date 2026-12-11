/**
 * Durations of the steps behind one response, sent as a `Server-Timing` header so a browser's network panel
 * shows where a slow content request spent its time. Each entry is a step name and its duration in whole
 * milliseconds; a step that ran more than once (a credential refresh after a refusal) appears once per run.
 *
 * Deployed Workers advance `Date.now()` only across I/O, so there a step that did no I/O (credentials already
 * cached in this isolate) measures 0 ms and the durations are time spent waiting on the network; a local
 * runtime's clock also counts computation. A request refused by the Access check gets no header. Nothing but
 * step names and durations is sent.
 */
export class Timing {
  private readonly entries: { name: string; ms: number }[] = [];

  /** Runs `step` and records how long it took under `name`, whether it resolved or threw. */
  async measure<T>(name: string, step: () => Promise<T>): Promise<T> {
    const started = Date.now();
    try {
      return await step();
    } finally {
      this.entries.push({ name, ms: Math.max(0, Date.now() - started) });
    }
  }

  /** The header value, e.g. `access;dur=3, cred;dur=412, s3;dur=58`, or null when nothing was measured. */
  header(): string | null {
    if (this.entries.length === 0) return null;
    return this.entries.map(({ name, ms }) => `${name};dur=${String(Math.round(ms))}`).join(", ");
  }

  /** Adds the header to `response` (a new Response, since fetched responses' headers can be immutable). */
  apply(response: Response): Response {
    const value = this.header();
    if (value === null) return response;
    const headers = new Headers(response.headers);
    headers.set("server-timing", value);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}
