/**
 * Shared by the transfer engine, its routes and its jobs, which import each
 * other's modules; kept apart so none of them imports in a cycle.
 */
import { rename, rm } from "node:fs/promises";

export class TransferError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

/**
 * `rename` over an existing file, retried briefly: on Windows a reader that
 * has the target open (a poll, a virus scanner, an indexer) makes it fail
 * with EPERM for a moment.
 */
export async function replaceFile(temp: string, target: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temp, target);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (attempt >= 20 || (code !== "EPERM" && code !== "EBUSY")) {
        await rm(temp, { force: true });
        throw e;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}
