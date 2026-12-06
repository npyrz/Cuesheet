// An adapter may observe cancellation only after its next I/O completes.
// Stop waiting at the deadline and still consume a late rejection.
export async function untilAborted<T>(
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([interrupted, work()]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
