import { ApiException, type Monei } from "@monei-js/node-sdk";
import type { AuthData } from "@saleor/app-sdk/APL";
import { z } from "zod";
import { getInstallationId } from "../db/installations.ts";
import type { createLocks } from "../db/locks.ts";
import type { Deadline } from "../deadline.ts";
import { log } from "../log.ts";
import { createMoneiClients } from "../monei/client.ts";
import { actionPayment } from "../monei/payment.ts";
import { toMajorUnits, toMinorUnits } from "../money.ts";
import type { TransactionActionEnum } from "../saleor/generated.ts";
import { saleorId } from "../saleor/id.ts";
import type { SessionRepository } from "./session.ts";

export const requestedPayload = z.object({
  transaction: z.object({ id: saleorId }),
  action: z.object({ amount: z.number().nonnegative(), currency: z.string() }),
});

const tryAgain = "Try again in a moment.";

export function isCaptured(status: string) {
  return status === "SUCCEEDED" || status === "PARTIALLY_REFUNDED" || status === "REFUNDED";
}

function isInProgress(error: unknown) {
  return (
    error instanceof ApiException &&
    ((error.statusCode === 400 &&
      error.message === "Request is in progress, please try again later") ||
      (error.statusCode === 409 && error.message === "Request already in progress"))
  );
}

export function isCleanRefusal(error: unknown): error is ApiException {
  return (
    error instanceof ApiException &&
    error.statusCode >= 400 &&
    error.statusCode < 500 &&
    error.statusCode !== 408 &&
    !isInProgress(error)
  );
}

export function readActionPayment(response: unknown, id: string, currency: string) {
  const payment = actionPayment.parse(response);
  if (payment.id !== id || payment.currency !== currency) {
    throw new Error("Unexpected MONEI payment identity or currency");
  }
  return payment;
}

export type RequestedRepository = SessionRepository & { locks: ReturnType<typeof createLocks> };

type RequestContext = { authData: AuthData; deadline: Deadline; payload: unknown };
type Payload = z.infer<typeof requestedPayload>;
type ActionContext<T> = {
  event: T;
  authData: AuthData;
  deadline: Deadline;
  amount: number;
  currency: string;
  createdAmount: number;
  monei: Monei;
  payment: z.infer<typeof actionPayment>;
  ids: { installationId: string; saleorTransactionId: string; paymentId: string };
  respondWithSuccess: (
    minorAmount: number,
    actions: TransactionActionEnum[],
    pspReference?: string,
  ) => Response;
  fail: (message: string) => Response;
};

function respondWithRetry() {
  return new Response("Payment action could not be confirmed", { status: 503 });
}

export function createRequestedActionHandler<T extends Payload>(
  repository: RequestedRepository,
  action: TransactionActionEnum,
  schema: z.ZodType<T>,
  act: (context: ActionContext<T>) => Promise<Response>,
) {
  return async (_request: Request, { authData, deadline, payload }: RequestContext) => {
    const event = schema.safeParse(payload).data;
    const fail = (message: string) => Response.json({ result: `${action}_FAILURE`, message });
    if (!event) return fail("Invalid transaction action.");

    const { currency } = event.action;
    let amount: number;
    try {
      amount = toMinorUnits(event.action.amount, currency);
    } catch {
      return fail("Invalid transaction action amount or currency.");
    }

    const installationId = getInstallationId(authData.saleorApiUrl);
    const saleorTransactionId = event.transaction.id;
    const record = await repository.transactions.getIntent(installationId, saleorTransactionId);
    const paymentId = record?.moneiPaymentId;
    if (!paymentId) return fail("Payment attempt not found.");

    const lease = await repository.locks.take(paymentId);
    if (!lease) return action === "REFUND" ? respondWithRetry() : fail(tryAgain);

    const ids = { installationId, saleorTransactionId, paymentId };
    try {
      const monei = await repository.getRecordedClient(
        ids,
        record,
        createMoneiClients(payload, deadline),
      );
      if (!monei) return fail("Credentials for this payment are unavailable.");

      const payment = readActionPayment(await monei.payments.get(paymentId), paymentId, currency);
      return await act({
        event,
        authData,
        deadline,
        amount,
        currency,
        createdAmount: record.amount,
        monei,
        payment,
        ids,
        respondWithSuccess: (minorAmount, actions, pspReference = paymentId) =>
          Response.json({
            result: `${action}_SUCCESS`,
            pspReference,
            amount: toMajorUnits(minorAmount, currency),
            actions,
          }),
        fail,
      });
    } catch (error) {
      if (isInProgress(error) && action !== "REFUND") return fail(tryAgain);
      if (isCleanRefusal(error)) return fail(error.message || "MONEI refused the payment action.");
      log("warning", "requested_payment_action_retry", ids, error);
      return respondWithRetry();
    } finally {
      // The action's outcome still applies if DynamoDB fails to remove the lease.
      await lease.release().catch((error: unknown) => {
        log("warning", "payment_lock_release_failed", ids, error);
      });
    }
  };
}
