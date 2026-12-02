import {
  DeleteItemCommand,
  Entity,
  GetItemCommand,
  item,
  number,
  PutItemCommand,
  string,
} from "dynamodb-toolbox";
import { isWriteConflict } from "./conflicts.ts";
import type { AppTable } from "./table.ts";

const UNKNOWN_OUTCOME_MS = 10 * 60_000;
const SUCCESS_MS = 60_000;

function buildExpiry(until: number) {
  return { until, expiresAt: Math.ceil(until / 1000) + 60 };
}

function getMarkerKey(moneiPaymentId: string) {
  return { PK: `REFUND_MARK#${moneiPaymentId}`, SK: "MARK" };
}

function matchMarkerOwner(installationId: string, idempotencyKey: string) {
  return {
    and: [
      { attr: "installationId" as const, eq: installationId },
      { attr: "idempotencyKey" as const, eq: idempotencyKey },
    ],
  };
}

export function createRefundMarkers(table: AppTable) {
  const entity = new Entity({
    name: "RefundMarker",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      installationId: string(),
      idempotencyKey: string(),
      confirmedTotal: number().optional(),
      until: number(),
      expiresAt: number().optional(),
    }),
  });

  return {
    async get(installationId: string, moneiPaymentId: string) {
      const { Item } = await entity
        .build(GetItemCommand)
        .key(getMarkerKey(moneiPaymentId))
        .options({ consistent: true })
        .send();
      if (!Item || Item.installationId !== installationId || Item.until <= Date.now())
        return undefined;
      return { idempotencyKey: Item.idempotencyKey, confirmedTotal: Item.confirmedTotal };
    },
    async set(
      installationId: string,
      moneiPaymentId: string,
      idempotencyKey: string,
      outcome: "unknown" | { confirmedTotal: number },
    ) {
      const now = Date.now();
      const confirmedTotal = outcome === "unknown" ? undefined : outcome.confirmedTotal;
      const duration = confirmedTotal === undefined ? UNKNOWN_OUTCOME_MS : SUCCESS_MS;
      try {
        await entity
          .build(PutItemCommand)
          .item({
            ...getMarkerKey(moneiPaymentId),
            installationId,
            idempotencyKey,
            confirmedTotal,
            ...buildExpiry(now + duration),
          })
          .options({
            condition: {
              or: [
                { attr: "PK", exists: false },
                { attr: "until", lte: now },
                matchMarkerOwner(installationId, idempotencyKey),
              ],
            },
          })
          .send();
        return "saved";
      } catch (error) {
        if (isWriteConflict(error)) return "held";
        throw error;
      }
    },
    async remove(installationId: string, moneiPaymentId: string, idempotencyKey: string) {
      await entity
        .build(DeleteItemCommand)
        .key(getMarkerKey(moneiPaymentId))
        .options({ condition: matchMarkerOwner(installationId, idempotencyKey) })
        .send();
    },
  };
}
