import type { APL } from "@saleor/app-sdk/APL";
import { z } from "zod";
import { modes, type createConfigs } from "../../db/configs.ts";
import type { createInstallations } from "../../db/installations.ts";
import { Deadline } from "../../deadline.ts";
import { log } from "../../log.ts";
import { createMoneiClients } from "../../monei/client.ts";
import { readMoneiHttpStatus } from "../../monei/errors.ts";
import { actionPayment } from "../../monei/payment.ts";
import { verifyCallbackSignature, type Credentials } from "../../monei/signature.ts";
import type { SessionRepository } from "../../payments/session.ts";
import type { SaleorClient } from "../../saleor/client.ts";
import { hasRecordedCharge, reportTransactionEvent } from "../../saleor/report.ts";
import { matchesInstallation } from "../../saleor/signingKeys.ts";
import { mapPaymentStatus } from "../../status.ts";

const callbackBody = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
const paymentResponse = actionPayment.extend({
  accountId: z.string(),
  livemode: z.boolean(),
  metadata: z.unknown().optional(),
});
const paymentMetadata = z.object({
  installationId: z.string().optional(),
  configId: z.string().optional(),
  saleorTransactionId: z.string().min(1).optional(),
});

export function createMoneiCallbackHandler(
  configs: ReturnType<typeof createConfigs>,
  installations: ReturnType<typeof createInstallations>,
  { transactions, decrypt, getRecordedClient }: SessionRepository,
  { apl, saleor }: { apl: APL; saleor: SaleorClient },
) {
  return async function handle(request: Request, installationId: string, configId: string) {
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }

    let isPaid = false;
    let signature: "verified" | "unsigned" = "unsigned";
    let knownConfig: { installationId: string; configId: string } | undefined;
    let paymentId: string | undefined;
    let saleorTransactionId: string | undefined;
    function finish(
      event: string,
      level: "info" | "warning" | "critical",
      status = 204,
      error?: unknown,
    ) {
      log(level, event, { signature, ...knownConfig, paymentId, saleorTransactionId }, error);
      return new Response(null, { status });
    }

    try {
      const deadline = new Deadline();
      const config = await configs.get(installationId, configId);
      if (!config) return finish("callback_unknown_config", "warning");
      knownConfig = { installationId, configId };

      const body = await request.text();
      const callback = callbackBody.safeParse(parseJson(body));
      if (!callback.success) return finish("callback_invalid_body", "warning", 401);

      const getClientForKey = createMoneiClients(undefined, deadline);
      const header = request.headers.get("monei-signature");
      const credentials: Credentials = {};
      if (header) {
        for (const mode of modes) {
          const credential = config.credentials[mode];
          if (!credential) continue;
          credentials[mode] = {
            key: await decrypt(credential.key),
            secret: credential.secret && (await decrypt(credential.secret)),
          };
        }
      }
      const verifiedModes = header
        ? verifyCallbackSignature(body, header, { mode: config.mode, credentials })
        : [];
      if (verifiedModes.length) signature = "verified";

      const id = callback.data.id;
      saleorTransactionId = await transactions.getPayment(installationId, id);
      if (signature === "unsigned" && !saleorTransactionId) {
        return finish("callback_unsigned_unknown_payment", "warning", 401);
      }
      let record = saleorTransactionId
        ? await transactions.getIntent(installationId, saleorTransactionId)
        : undefined;
      if (saleorTransactionId && (record?.moneiPaymentId !== id || record.configId !== configId)) {
        return finish("callback_payment_binding_mismatch", "critical");
      }
      if (record) paymentId = id;

      const fetchModes = record ? [record.mode] : verifiedModes;
      let payment: z.output<typeof paymentResponse> | undefined;
      for (const [index, mode] of fetchModes.entries()) {
        const credential = config.credentials[mode];
        const monei =
          record && saleorTransactionId
            ? await getRecordedClient(
                { installationId, saleorTransactionId },
                record,
                getClientForKey,
                config,
              )
            : credentials[mode] && getClientForKey(credentials[mode].key);
        if (!monei) return finish("callback_payment_credentials_unavailable", "critical");
        try {
          const fetched = paymentResponse.safeParse(await monei.payments.get(id));
          if (!fetched.success || fetched.data.id !== id) {
            return finish("callback_payment_response_invalid", "critical");
          }
          if (
            fetched.data.accountId === credential?.accountId &&
            fetched.data.livemode === (mode === "live")
          ) {
            payment = fetched.data;
            break;
          }
        } catch (error) {
          // A signing secret can verify for both modes. Try the other mode after a 404.
          if (readMoneiHttpStatus(error) !== 404 || index + 1 === fetchModes.length) throw error;
        }
      }
      if (!payment) return finish("callback_payment_account_mismatch", "critical");
      paymentId = id;
      isPaid = payment.status === "SUCCEEDED" || payment.status === "AUTHORIZED";

      const metadata = paymentMetadata.safeParse(payment.metadata ?? {});
      if (
        !metadata.success ||
        (metadata.data.installationId !== undefined &&
          metadata.data.installationId !== installationId) ||
        (metadata.data.configId !== undefined && metadata.data.configId !== configId) ||
        (saleorTransactionId &&
          metadata.data.saleorTransactionId !== undefined &&
          metadata.data.saleorTransactionId !== saleorTransactionId)
      ) {
        return finish("callback_payment_metadata_mismatch", "critical");
      }

      if (!record) {
        const metadataId = metadata.data.saleorTransactionId;
        if (
          metadata.data.installationId !== installationId ||
          metadata.data.configId !== configId ||
          !metadataId
        ) {
          return finish("callback_payment_metadata_missing", "critical");
        }
        record = await transactions.getIntent(installationId, metadataId);
        if (!record) return finish("callback_intent_missing", "critical");
        if (
          record.configId !== configId ||
          (record.mode === "live") !== payment.livemode ||
          record.accountId !== payment.accountId
        ) {
          return finish("callback_payment_binding_mismatch", "critical");
        }
        const binding = await transactions.bindPayment(installationId, {
          configId,
          moneiPaymentId: paymentId,
          saleorTransactionId: metadataId,
          sourceUuid: record.sourceUuid,
        });
        if (binding === "mismatch") return finish("callback_payment_binding_mismatch", "critical");
        saleorTransactionId = metadataId;
      }
      if (!saleorTransactionId) return finish("callback_intent_missing", "critical");

      const installation = await installations.get(installationId);
      const auth = installation && (await apl.get(installation.saleorApiUrl));
      if (!auth || !installation) {
        return finish("callback_app_token_missing", isPaid ? "critical" : "warning", installation ? 502 : 204);
      }
      if (!matchesInstallation(auth, installation)) {
        return finish("callback_registration_changed", isPaid ? "critical" : "warning", 502);
      }

      let hasCharge = false;
      if (payment.status === "REFUNDED" || payment.status === "PARTIALLY_REFUNDED") {
        const hasRecordedSaleorCharge = await hasRecordedCharge(saleor, auth, saleorTransactionId, deadline);
        if (hasRecordedSaleorCharge === null) return finish("callback_transaction_gone", "critical");
        hasCharge = hasRecordedSaleorCharge;
      }
      const event = mapPaymentStatus(payment, {
        context: "callback",
        actionType: record.actionType,
        hasCharge,
      });
      if (!event) return finish("callback_no_event", "info");

      const outcome = await reportTransactionEvent(
        saleor,
        auth,
        { ...event, id: saleorTransactionId, type: event.result },
        deadline,
      );
      return outcome === "gone"
        ? finish("callback_transaction_gone", "critical")
        : finish("callback_event_reported", "info");
    } catch (error) {
      return finish("callback_failed", isPaid ? "critical" : "warning", 502, error);
    }
  };
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}
