import {
  readActionPayment,
  createRequestedActionHandler,
  requestedPayload,
  type RequestedRepository,
} from "../../payments/requested.ts";

export function createTransactionCancelationRequestedHandler(repository: RequestedRepository) {
  return createRequestedActionHandler(repository, "CANCEL", requestedPayload, async (context) => {
    const { amount, currency, fail, monei, payment, respondWithSuccess } = context;
    if (amount > 0 && amount < payment.amount) {
      return fail("Partial cancellation is unavailable.");
    }

    switch (payment.status) {
      case "AUTHORIZED":
      case "PENDING": {
        const canceled = readActionPayment(
          await monei.payments.cancel(payment.id),
          payment.id,
          currency,
        );
        if (canceled.status !== "CANCELED") {
          return fail(canceled.statusMessage || "MONEI did not confirm the cancellation.");
        }
        break;
      }
      case "CANCELED":
      case "EXPIRED":
      case "FAILED":
        break;
      default:
        return fail(payment.statusMessage || "The payment cannot be canceled.");
    }
    return respondWithSuccess(amount, []);
  });
}
