import { ApiException } from "@monei-js/node-sdk";
import { z } from "zod";

const httpStatus = z.int().min(100).max(599);
const responseStatus = z.object({ response: z.object({ status: httpStatus }) });
const safeNames = new Set(["AbortError", "AxiosError", "CanceledError", "TimeoutError"]);
// Provider messages can echo submitted customer details. Only log fixed messages we recognize.
const safeMessages = new Set([
  "Customer not found",
  "Request already in progress",
  "Request is in progress, please try again later",
  "Signature verification failed",
]);
const requestId = z.uuid();

export function readMoneiHttpStatus(error: unknown) {
  return error instanceof ApiException
    ? httpStatus.safeParse(error.statusCode).data
    : responseStatus.safeParse(error).data?.response.status;
}

export function sanitizeError(error: unknown) {
  if (error instanceof ApiException) {
    return {
      name: "ApiException",
      status: error.status === "ERROR" ? error.status : undefined,
      statusCode: readMoneiHttpStatus(error),
      requestId: requestId.safeParse(error.requestId).data,
      message: safeMessages.has(error.message) ? error.message : undefined,
    };
  }

  return {
    name: error instanceof Error && safeNames.has(error.name) ? error.name : "Error",
    status: readMoneiHttpStatus(error),
  };
}
