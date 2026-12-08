import { Failure } from "./failure";

// Runs `action` with a signal that aborts after `ms`. Fails with 504 then, even if `action` ignores the signal.
export async function withTimeout<T>(ms: number, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Failure(504, "timeout"));
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([action(controller.signal), expired]);
  } catch (error) {
    // An aborted fetch may reject first, with an error of its own.
    throw controller.signal.aborted ? new Failure(504, "timeout") : error;
  } finally {
    clearTimeout(timer);
  }
}
