import { createHash } from "node:crypto";
import {
  boolean,
  ConditionCheck,
  Entity,
  GetItemCommand,
  item,
  string,
  UpdateItemCommand,
} from "dynamodb-toolbox";
import type { AppTable } from "./table.ts";

export function getInstallationId(saleorApiUrl: string): string {
  return createHash("sha256").update(saleorApiUrl).digest("base64url").slice(0, 22);
}

export function getInstallationPartition(installationId: string): string {
  return `INSTALLATION#${installationId}`;
}

function getInstallationKey(installationId: string) {
  return { PK: getInstallationPartition(installationId), SK: "INSTALLATION" };
}

export type InstallationRegistration = { appId: string; signingKeys?: string };

function matchRegistration({ appId, signingKeys }: InstallationRegistration) {
  return [
    { attr: "appId", eq: appId },
    signingKeys === undefined
      ? ({ attr: "signingKeys", exists: false } as const)
      : ({ attr: "signingKeys", eq: signingKeys } as const),
  ] as const;
}

export function createInstallations(table: AppTable) {
  const entity = new Entity({
    name: "Installation",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      saleorApiUrl: string(),
      appId: string(),
      signingKeys: string().optional(),
      needsConfirmation: boolean(),
      discardingConfigs: boolean().optional(),
    }),
  });

  async function get(installationId: string) {
    const { Item } = await entity
      .build(GetItemCommand)
      .key(getInstallationKey(installationId))
      .options({ consistent: true })
      .send();
    return Item;
  }

  return {
    get,
    buildWriteCheck(
      installationId: string,
      registration: InstallationRegistration,
      { discarding: isDiscarding = false }: { discarding?: boolean } = {},
    ) {
      return entity
        .build(ConditionCheck)
        .key(getInstallationKey(installationId))
        .condition({
          and: [
            ...matchRegistration(registration),
            { attr: "needsConfirmation", eq: isDiscarding },
            ...(isDiscarding ? [{ attr: "discardingConfigs", eq: true } as const] : []),
          ],
        });
    },
    async startDiscard(installationId: string, registration: InstallationRegistration) {
      await entity
        .build(UpdateItemCommand)
        .item({ ...getInstallationKey(installationId), discardingConfigs: true })
        .options({
          condition: {
            and: [...matchRegistration(registration), { attr: "needsConfirmation", eq: true }],
          },
        })
        .send();
    },
    async confirm(
      installationId: string,
      registration: InstallationRegistration,
      { discarded: hasDiscarded = false }: { discarded?: boolean } = {},
    ) {
      await entity
        .build(UpdateItemCommand)
        .item({
          ...getInstallationKey(installationId),
          needsConfirmation: false,
          discardingConfigs: false,
        })
        .options({
          condition: {
            and: [
              ...matchRegistration(registration),
              { attr: "needsConfirmation", eq: true },
              hasDiscarded
                ? { attr: "discardingConfigs", eq: true }
                : { not: { attr: "discardingConfigs", eq: true } },
            ],
          },
        })
        .send();
    },
    async register(
      saleorApiUrl: string,
      appId: string,
      signingKeys?: string,
      previousSigningKeys?: string,
    ) {
      const installationId = getInstallationId(saleorApiUrl);
      const current = await get(installationId);

      await entity
        .build(UpdateItemCommand)
        .item({
          ...getInstallationKey(installationId),
          saleorApiUrl,
          appId,
          ...(signingKeys && { signingKeys }),
          needsConfirmation:
            current !== undefined &&
            (current.appId !== appId ||
              current.needsConfirmation ||
              (signingKeys !== undefined &&
                signingKeys !== (current.signingKeys ?? previousSigningKeys))),
        })
        .options({
          condition: current
            ? {
                and: [
                  ...matchRegistration(current),
                  { attr: "needsConfirmation", eq: current.needsConfirmation },
                ],
              }
            : { attr: "PK", exists: false },
        })
        .send();
    },
  };
}

export type InstallationWriteCheck = ReturnType<ReturnType<typeof createInstallations>["buildWriteCheck"]>;
