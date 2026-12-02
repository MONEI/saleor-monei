import {
  isCaptured,
  readActionPayment,
  createRequestedActionHandler,
  requestedPayload,
  type RequestedRepository,
} from "../../payments/requested.ts";
import { toMajorUnits } from "../../money.ts";
import type { SaleorClient } from "../../saleor/client.ts";
import { reportTransactionEvent } from "../../saleor/report.ts";

export function createTransactionChargeRequestedHandler(repository: RequestedRepository, saleor: SaleorClient) {
  return createRequestedActionHandler(repository, "CHARGE", requestedPayload, async (context) => {
    const { amount, authData, createdAmount, currency, deadline, fail, ids, monei, respondWithSuccess } =
      context;
    const { paymentId, saleorTransactionId } = ids;
    let { payment } = context;
    if (payment.status === "AUTHORIZED") {
      if (amount > payment.amount) return fail("Charge exceeds the authorized amount.");
      const captured = await monei.payments.capture(paymentId, { amount });
      payment = readActionPayment(captured, paymentId, currency);
      if (payment.status !== "SUCCEEDED") {
        return fail(payment.statusMessage || "MONEI did not confirm the capture.");
      }
    } else if (!isCaptured(payment.status)) {
      return fail(payment.statusMessage || "The payment cannot be captured.");
    }

    if (payment.amount < createdAmount) {
      const release = await reportTransactionEvent(
        saleor,
        authData,
        {
          id: saleorTransactionId,
          type: "CANCEL_SUCCESS",
          pspReference: `${paymentId}-c`,
          amount: toMajorUnits(createdAmount - payment.amount, currency),
        },
        deadline,
      );
      if (release !== "done") throw new Error("Saleor did not record the authorization release");
    }

    return respondWithSuccess(payment.amount, payment.status === "REFUNDED" ? [] : ["REFUND"]);
  });
}
