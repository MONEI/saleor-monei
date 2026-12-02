import { z } from "zod";
import type { createRefundMarkers } from "../../db/refundMarkers.ts";
import { log } from "../../log.ts";
import { toMajorUnits, toMinorUnits } from "../../money.ts";
import {
  isCaptured,
  isCleanRefusal,
  readActionPayment,
  createRequestedActionHandler,
  requestedPayload,
  type RequestedRepository,
} from "../../payments/requested.ts";
import type { SaleorClient } from "../../saleor/client.ts";
import { readTransactionCharge } from "../../saleor/report.ts";

const refundPayload = requestedPayload.extend({
  idempotencyKey: z.string().min(1),
});
const previousRefund = "A previous refund is still being confirmed; try again in a few minutes.";

export function createTransactionRefundRequestedHandler(
  repository: RequestedRepository,
  saleor: SaleorClient,
  markers: ReturnType<typeof createRefundMarkers>,
) {
  return createRequestedActionHandler(repository, "REFUND", refundPayload, async (context) => {
    const { amount, authData, currency, deadline, event, fail, ids, monei, payment, respondWithSuccess } = context;
    const { installationId, paymentId, saleorTransactionId } = ids;
    const markerKey = [installationId, paymentId, event.idempotencyKey] as const;
    if (!isCaptured(payment.status)) {
      return fail(payment.statusMessage || "The payment cannot be refunded.");
    }
    if (amount === 0) return fail("The refund amount must be positive.");

    const transaction = await readTransactionCharge(saleor, authData, saleorTransactionId, deadline);
    if (!transaction) throw new Error("Saleor transaction not found for refund");
    const saleorRefunded = toMinorUnits(transaction.refundedAmount.amount, currency);
    const moneiRefunded = payment.refundedAmount ?? 0;
    const difference = moneiRefunded - saleorRefunded;
    const respondWithRefund = (total: number) =>
      respondWithSuccess(amount, total < payment.amount ? ["REFUND"] : [], `${paymentId}-r${total}`);

    const marker = await markers.get(installationId, paymentId);
    if (marker) {
      const { confirmedTotal, idempotencyKey } = marker;
      if (confirmedTotal !== undefined && saleorRefunded >= confirmedTotal) {
        if (idempotencyKey === event.idempotencyKey) return respondWithRefund(confirmedTotal);
        await markers.remove(installationId, paymentId, idempotencyKey);
      } else if (idempotencyKey !== event.idempotencyKey) {
        return fail(previousRefund);
      }
    }

    if (difference === amount) {
      if ((await markers.set(...markerKey, { confirmedTotal: moneiRefunded })) === "held")
        return fail(previousRefund);
      return respondWithRefund(moneiRefunded);
    }
    if (difference > 0) {
      const missing = toMajorUnits(difference, currency).toFixed(2);
      return fail(
        `MONEI shows ${missing} refunded that Saleor does not; refund exactly ${missing} to record it.`,
      );
    }
    if (difference < 0) {
      log("critical", "refund_total_exceeds_monei", ids);
      return fail("Saleor shows more refunded than MONEI; contact support.");
    }
    if (amount > payment.amount - moneiRefunded)
      return fail("Refund exceeds the remaining amount.");
    if ((await markers.set(...markerKey, "unknown")) === "held") return fail(previousRefund);

    const total = moneiRefunded + amount;
    let confirmedTotal: number;
    try {
      const response = await monei.payments.refund(paymentId, { amount });
      confirmedTotal = readActionPayment(response, paymentId, currency).refundedAmount ?? 0;
    } catch (error) {
      if (isCleanRefusal(error)) await markers.remove(...markerKey);
      throw error;
    }
    if (confirmedTotal < total) throw new Error("MONEI did not confirm the requested refund");
    if ((await markers.set(...markerKey, { confirmedTotal: total })) === "held")
      throw new Error("The confirmed refund marker is held by another request");
    return respondWithRefund(total);
  });
}
