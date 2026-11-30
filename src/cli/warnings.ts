/**
 * Node < 24 prints "ExperimentalWarning: SQLite is an experimental feature" on every run.
 * Drop exactly that warning; everything else goes to `sink` (tests) or Node's normal handling.
 * Returns a function that restores the original process.emitWarning.
 */
export function installWarningFilter(sink?: (w: Error) => void): () => void {
  const original = process.emitWarning;
  const patched = function (this: unknown, warning: string | Error, ...args: unknown[]): void {
    const opt = args[0];
    const type = typeof opt === 'string' ? opt : (opt as { type?: string } | undefined)?.type;
    const name = warning instanceof Error ? warning.name : type ?? 'Warning';
    const message = warning instanceof Error ? warning.message : String(warning);
    if (name === 'ExperimentalWarning' && /SQLite/i.test(message)) return;
    if (sink) {
      const e = new Error(message);
      e.name = name;
      sink(e);
      return;
    }
    (original as (...a: unknown[]) => void).call(process, warning, ...args);
  };
  process.emitWarning = patched as typeof process.emitWarning;
  return () => {
    process.emitWarning = original;
  };
}
