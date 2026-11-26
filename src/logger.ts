// Structured, per-call logging for Roon API calls (Milestone 5 hardening).
//
// stdout is reserved for the MCP JSON-RPC stream, so every diagnostic line goes
// to stderr. Each Roon API call is wrapped in `call(...)`, which logs failures
// and can also log a compact summary of successful calls.

export interface RoonCallLogger {
  /**
   * Time a single Roon API call and return or rethrow its result unchanged.
   * Rejections are logged at error level. Success logging is optional.
   *
   * @param op        Short operation name, e.g. "browse" or "get_zones".
   * @param params    Request parameters, logged as-is (Roon browse params hold
   *                  no secrets). Pass `{}` when there are none.
   * @param fn        The async call to time.
   * @param summarize Optional: derive a compact result summary to log instead
   *                  of the full (often large) response body.
   */
  call<T>(
    op: string,
    params: unknown,
    fn: () => Promise<T>,
    summarize?: (result: T) => unknown,
  ): Promise<T>;
}

/** A no-op logger: runs the call without emitting anything. Default in tests. */
export const silentLogger: RoonCallLogger = {
  call: (_op, _params, fn) => fn(),
};

/**
 * Writes compact `[roon-call] {json}` lines to stderr or an injected sink.
 */
export function createStderrLogger(
  sink: (line: string) => void = (line) => void process.stderr.write(line),
  logSuccess = false,
): RoonCallLogger {
  return {
    async call(op, params, fn, summarize) {
      const started = Date.now();
      try {
        const result = await fn();
        if (logSuccess) {
          sink(format({
            lvl: "info",
            op,
            ms: Date.now() - started,
            params,
            result: summarize?.(result),
          }));
        }
        return result;
      } catch (err) {
        const e = err as { code?: unknown; message?: unknown };
        sink(
          format({
            lvl: "error",
            op,
            ms: Date.now() - started,
            params,
            error: {
              code: typeof e?.code === "string" ? e.code : undefined,
              message: typeof e?.message === "string" ? e.message : String(err),
            },
          }),
        );
        throw err;
      }
    },
  };
}

function format(record: Record<string, unknown>): string {
  const clean: Record<string, unknown> = { t: new Date().toISOString() };
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) clean[key] = value;
  }
  return `[roon-call] ${JSON.stringify(clean)}\n`;
}

/**
 * Keep library console chatter off the MCP stdout stream and forward only
 * console errors to stderr. Returns a restore function for tests.
 */
export function redirectConsoleToStderr(
  sink: (line: string) => void = (line) => void process.stderr.write(line),
): () => void {
  const original = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    debug: console.debug.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };
  const discard = () => {};
  console.log = discard;
  console.info = discard;
  console.debug = discard;
  console.warn = discard;
  console.error = (...args: unknown[]) => sink(`${args.map(String).join(" ")}\n`);
  return () => {
    console.log = original.log;
    console.info = original.info;
    console.debug = original.debug;
    console.warn = original.warn;
    console.error = original.error;
  };
}
