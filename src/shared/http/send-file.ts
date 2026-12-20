import type { Response } from "express";

const CLIENT_DISCONNECT_CODES = new Set([
  "ECONNABORTED",
  "ECONNRESET",
  "EPIPE",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

export function isClientDisconnectError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; message?: unknown };
  if (
    typeof record.code === "string" &&
    CLIENT_DISCONNECT_CODES.has(record.code)
  ) {
    return true;
  }
  return (
    typeof record.message === "string" &&
    (record.message === "Request aborted" ||
      record.message.includes("write EPIPE") ||
      record.message.includes("ECONNRESET"))
  );
}

/**
 * Send a file and resolve once the transfer finishes.
 * Errors after headers are sent or caused by client disconnects are cleaned up
 * and resolve to null so callers never send a second response on a finished or
 * aborted socket. Unexpected server/filesystem errors before headers are sent
 * are returned to the caller.
 */
export function sendDownload(
  response: Response,
  absolutePath: string,
): Promise<Error | null> {
  return new Promise((resolve) => {
    if (response.destroyed || response.writableEnded || response.req?.destroyed) {
      resolve(null);
      return;
    }

    response.sendFile(absolutePath, (error) => {
      if (!error) {
        resolve(null);
        return;
      }

      const disconnected =
        isClientDisconnectError(error) ||
        response.destroyed ||
        response.writableEnded ||
        Boolean(response.req?.destroyed);

      if (response.headersSent || disconnected) {
        if (!disconnected) {
          const code = (error as { code?: unknown }).code;
          console.error("File response failed after headers were sent", {
            code: typeof code === "string" ? code : undefined,
            message: error.message,
          });
        }
        if (response.headersSent && !response.destroyed && !response.writableEnded) {
          response.destroy();
        }
        resolve(null);
        return;
      }

      resolve(error);
    });
  });
}
