import type { Monei, Payment } from "@monei-js/node-sdk";
import { log } from "../log.ts";
import type { SessionRepository } from "./session.ts";

const alreadyPaid = "This checkout is already paid.";
const inProgress = "A payment for this checkout is in progress.";
const cannotVerify = "A payment for this checkout is in progress or cannot be verified.";
const paid = new Set<Payment["status"]>([
  "AUTHORIZED",
  "SUCCEEDED",
  "PARTIALLY_REFUNDED",
  "PAID_OUT",
]);
const terminal = new Set<Payment["status"]>(["FAILED", "CANCELED", "EXPIRED", "REFUNDED"]);

export async function guardCheckout(
  repository: SessionRepository,
  installationId: string,
  sourceUuid: string,
  getClientForKey: (key: string) => Monei,
) {
  const { transactions } = repository;
  const paymentIds = await transactions.listCheckoutPayments(installationId, sourceUuid);
  const pruned: string[] = [];
  const attempts = await Promise.all(
    paymentIds.map(async (paymentId) => {
      const saleorTransactionId = await transactions.getPayment(installationId, paymentId);
      if (!saleorTransactionId) return;
      const ids = { installationId, saleorTransactionId, paymentId };
      const record = await transactions.getIntent(installationId, saleorTransactionId);
      if (record?.moneiPaymentId !== paymentId) return;
      try {
        const monei = await repository.getRecordedClient(ids, record, getClientForKey);
        if (!monei) return;
        const { status } = await monei.payments.get(paymentId);
        return { paymentId, status, monei };
      } catch (error) {
        log("warning", "checkout_payment_fetch_failed", ids, error);
        return;
      }
    }),
  );
  for (const attempt of attempts) {
    if (attempt && terminal.has(attempt.status)) pruned.push(attempt.paymentId);
  }
  try {
    if (attempts.some((attempt) => attempt && paid.has(attempt.status)))
      return alreadyPaid;
    if (attempts.some((attempt) => !attempt)) return cannotVerify;
    if (
      attempts.some(
        (attempt) => attempt && !terminal.has(attempt.status) && attempt.status !== "PENDING",
      )
    )
      return inProgress;

    for (const attempt of attempts) {
      if (attempt?.status !== "PENDING") continue;
      try {
        const { status } = await attempt.monei.payments.cancel(attempt.paymentId);
        if (paid.has(status)) return alreadyPaid;
        if (!terminal.has(status)) return inProgress;
        pruned.push(attempt.paymentId);
      } catch {
        return inProgress;
      }
    }
  } finally {
    await transactions.removeCheckoutPayments(installationId, sourceUuid, pruned);
  }
}
