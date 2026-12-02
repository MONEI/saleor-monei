import {
  DeleteItemCommand,
  Entity,
  item,
  map,
  number,
  PutItemCommand,
  string,
  UpdateItemCommand,
} from "dynamodb-toolbox";
import type { InputValue } from "dynamodb-toolbox";
import { connectLifetimeSeconds } from "../connect/messages.ts";
import { configAttributes } from "./configs.ts";
import { isWriteConflict } from "./conflicts.ts";
import type { InstallationRegistration } from "./installations.ts";
import type { AppTable } from "./table.ts";

const stateFields = item({
  installationId: string(),
  appId: string(),
  signingKeys: string().optional(),
  configId: string(),
  draft: map(configAttributes).optional(),
  verifier: string(),
  brokerUrl: string(),
});

function getConnectKey(state: string) {
  return { PK: `CONNECT#${state}`, SK: "CONNECT" };
}

export function createConnectStates(table: AppTable) {
  const entity = new Entity({
    name: "ConnectState",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      ...stateFields.attributes,
      browserNonceHash: string().optional(),
      expiresAt: number(),
    }),
  });

  return {
    async create(state: string, fields: InputValue<typeof stateFields>) {
      await entity
        .build(PutItemCommand)
        .item({
          ...getConnectKey(state),
          ...fields,
          expiresAt: Math.floor(Date.now() / 1000) + connectLifetimeSeconds,
        })
        .options({ condition: { attr: "PK", exists: false } })
        .send();
    },
    async authorizeBrowser(
      installationId: string,
      { appId, signingKeys }: InstallationRegistration,
      state: string,
      browserNonceHash: string,
    ) {
      try {
        const { Attributes } = await entity
          .build(UpdateItemCommand)
          .item({ ...getConnectKey(state), browserNonceHash })
          .options({
            returnValues: "ALL_NEW",
            condition: {
              and: [
                { attr: "installationId", eq: installationId },
                { attr: "appId", eq: appId },
                signingKeys === undefined
                  ? { attr: "signingKeys", exists: false }
                  : { attr: "signingKeys", eq: signingKeys },
                { attr: "expiresAt", gt: Math.floor(Date.now() / 1000) },
                { attr: "browserNonceHash", exists: false },
              ],
            },
          })
          .send();
        return Attributes?.brokerUrl;
      } catch (error) {
        if (isWriteConflict(error)) return undefined;
        throw error;
      }
    },
    async consume(state: string, browserNonceHash: string) {
      try {
        const { Attributes } = await entity
          .build(DeleteItemCommand)
          .key(getConnectKey(state))
          .options({
            returnValues: "ALL_OLD",
            condition: {
              and: [
                { attr: "browserNonceHash", eq: browserNonceHash },
                { attr: "expiresAt", gt: Math.floor(Date.now() / 1000) },
              ],
            },
          })
          .send();
        return Attributes;
      } catch (error) {
        if (isWriteConflict(error)) return undefined;
        throw error;
      }
    },
  };
}
