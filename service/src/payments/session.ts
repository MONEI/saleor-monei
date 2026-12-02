import type { Monei, Payment } from "@monei-js/node-sdk";
import type { createSecrets } from "../crypto/secrets.ts";
import type { createChannels } from "../db/channels.ts";
import type { createConfigs, Mode } from "../db/configs.ts";
import type { createInstallations } from "../db/installations.ts";
import type { createTransactions } from "../db/transactions.ts";
import type { TransactionFlowStrategyEnum } from "../saleor/generated.ts";
import { log } from "../log.ts";
import { mapPaymentStatus } from "../status.ts";

type Action = TransactionFlowStrategyEnum;
type RecordCredentials = { configId: string; mode: Mode; accountId: string };
type SessionIds = { installationId: string; saleorTransactionId: string; paymentId?: string };

export function respondWithPendingSession(action: Action) {
  return Response.json({ result: `${action}_ACTION_REQUIRED`, data: { pending: true } });
}

export function respondWithSessionFailure(action: Action, message: string) {
  return Response.json({ result: `${action}_FAILURE`, message });
}

export function respondWithSessionStatus(payment: Payment, action: Action, { hasCharge }: { hasCharge: boolean }) {
  const event = mapPaymentStatus(payment, {
    context: "session",
    actionType: action,
    hasCharge,
  });
  if (!event) return respondWithPendingSession(action);

  // Saleor's session schema calls this field "actions"; its report mutation uses "availableActions".
  const { availableActions, ...response } = event;
  return Response.json({ ...response, actions: availableActions });
}

export function createSessionRepository({
  installations,
  channels,
  configs,
  transactions,
  secrets,
}: {
  installations: ReturnType<typeof createInstallations>;
  channels: ReturnType<typeof createChannels>;
  configs: ReturnType<typeof createConfigs>;
  transactions: ReturnType<typeof createTransactions>;
  secrets: ReturnType<typeof createSecrets>;
}) {
  return {
    transactions,
    decrypt: secrets.decrypt,
    async getActiveConfig(installationId: string, appId: string, channelId: string) {
      const [installation, configId] = await Promise.all([
        installations.get(installationId),
        channels.get(installationId, channelId),
      ]);
      if (installation?.appId !== appId || installation.needsConfirmation || !configId) return;

      const config = await configs.getActive(installationId, configId);
      const credential = config?.credentials[config.mode];
      if (!config || !credential) return;
      return { ...config, configId, credential };
    },
    async getRecordedClient(
      ids: SessionIds,
      record: RecordCredentials,
      getClientForKey: (key: string) => Monei,
      config?: NonNullable<Awaited<ReturnType<typeof configs.get>>>,
    ) {
      config ??= await configs.get(ids.installationId, record.configId);
      const credential = config?.credentials[record.mode];
      if (credential?.accountId !== record.accountId) {
        log("critical", "payment_credentials_unavailable", {
          ...ids,
          configId: record.configId,
        });
        return;
      }
      return getClientForKey(await secrets.decrypt(credential.key));
    },
  };
}

export type SessionRepository = ReturnType<typeof createSessionRepository>;

export async function readPaymentSession(
  repository: SessionRepository,
  ids: SessionIds,
  record: RecordCredentials & { actionType: Action; moneiPaymentId: string },
  { hasCharge }: { hasCharge: boolean },
  getClientForKey: (key: string) => Monei,
) {
  const { actionType, moneiPaymentId, configId } = record;
  try {
    const monei = await repository.getRecordedClient(ids, record, getClientForKey);
    if (!monei) return respondWithSessionFailure(actionType, "The original payment account is unavailable.");
    return respondWithSessionStatus(await monei.payments.get(moneiPaymentId), actionType, { hasCharge });
  } catch (error) {
    log("warning", "payment_fetch_failed", { ...ids, configId, paymentId: moneiPaymentId }, error);
    return respondWithPendingSession(actionType);
  }
}
