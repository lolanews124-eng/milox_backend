import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";

import { AppError } from "../errors/app-error.js";
import { isAppError } from "../errors/app-error.js";
import { isClientDisconnectError } from "./send-file.js";

export const notFoundHandler: RequestHandler = (_request, _response, next) => {
  next(new AppError("NOT_FOUND", "Route not found", 404));
};

export const errorHandler: ErrorRequestHandler = (
  error: unknown,
  request,
  response,
  // Express detects error-handling middleware strictly by 4 parameters.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _next,
) => {
  const clientAborted =
    isClientDisconnectError(error) ||
    (isAppError(error) && error.code === "REQUEST_ABORTED");
  // Do NOT use `request.destroyed` alone: in Node 22, IncomingMessage auto-destroys
  // once the request body stream finishes reading while the socket is still open.
  const requestDisconnected =
    response.destroyed ||
    Boolean(response.socket?.destroyed) ||
    Boolean(request.aborted);

  if (clientAborted && (requestDisconnected || response.writableEnded)) {
    if (!response.destroyed && !response.writableEnded) {
      response.destroy();
    }
    return;
  }

  if (response.headersSent || response.writableEnded) {
    if (!clientAborted) {
      console.error("Request error after headers were sent", {
        requestId: request.requestId,
        method: request.method,
        path: request.originalUrl,
        error: error instanceof Error ? error.stack ?? error.message : error,
      });
    }
    if (!response.destroyed && !response.writableEnded) {
      response.destroy();
    }
    return;
  }

  // Client closed socket while waiting for response before any headers were sent.
  if (requestDisconnected) {
    if (!(error instanceof ZodError) && !isAppError(error) && !clientAborted) {
      console.error("Unhandled request error after client disconnect", {
        requestId: request.requestId,
        method: request.method,
        path: request.originalUrl,
        error: error instanceof Error ? error.stack ?? error.message : error,
      });
    }
    if (!response.destroyed && !response.writableEnded) {
      response.destroy();
    }
    return;
  }

  if (error instanceof ZodError) {
    response.status(400).json({
      success: false,
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed",
        details: error.issues.map((issue) => ({
          field: issue.path.join("."),
          issue: issue.code,
        })),
      },
      meta: { requestId: request.requestId },
    });
    return;
  }

  if (isAppError(error)) {
    response.status(error.statusCode).json({
      success: false,
      error: {
        code: error.code,
        message: error.message,
        details: error.details,
      },
      meta: { requestId: request.requestId },
    });
    return;
  }

  console.error("Unhandled request error", {
    requestId: request.requestId,
    method: request.method,
    path: request.originalUrl,
    error: error instanceof Error ? error.stack ?? error.message : error,
  });

  response.status(500).json({
    success: false,
    error: {
      code: "INTERNAL_ERROR",
      message: "An unexpected error occurred",
      details: [],
    },
    meta: { requestId: request.requestId },
  });
};
