import {
  DeleteItemCommand,
  Entity,
  GetItemCommand,
  item,
  PutItemCommand,
  QueryCommand,
  string,
} from "dynamodb-toolbox";
import type { Mode } from "./configs.ts";
import { isWriteConflict } from "./conflicts.ts";
import { getInstallationPartition } from "./installations.ts";
import type { AppTable } from "./table.ts";

export type CustomerScope = { saleorUserId: string; accountId: string; mode: Mode };
type CustomerMapping = { moneiCustomerId: string; dateJoined: string };
type CustomerRow = Pick<CustomerScope, "accountId" | "mode"> & CustomerMapping;

function getCustomerPrefix(saleorUserId: string) {
  return `CUSTOMER#${saleorUserId}#`;
}

function getCustomerKey(installationId: string, { saleorUserId, accountId, mode }: CustomerScope) {
  return {
    PK: getInstallationPartition(installationId),
    SK: `${getCustomerPrefix(saleorUserId)}${accountId}#${mode}`,
  };
}

export function createCustomers(table: AppTable) {
  const entity = new Entity({
    name: "CustomerMapping",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      moneiCustomerId: string(),
      dateJoined: string(),
    }),
  });

  return {
    async get(installationId: string, scope: CustomerScope) {
      const { Item } = await entity
        .build(GetItemCommand)
        .key(getCustomerKey(installationId, scope))
        .options({ consistent: true })
        .send();
      return Item;
    },
    async list(installationId: string, saleorUserId: string): Promise<CustomerRow[]> {
      const prefix = getCustomerPrefix(saleorUserId);
      const { Items = [] } = await table
        .build(QueryCommand)
        .entities(entity)
        .query({ partition: getInstallationPartition(installationId), range: { beginsWith: prefix } })
        .options({ consistent: true, maxPages: Infinity })
        .send();

      return Items.map(({ SK, moneiCustomerId, dateJoined }) => {
        const [accountId, mode] = SK.slice(prefix.length).split("#");
        if (!accountId || (mode !== "test" && mode !== "live"))
          throw new Error("Invalid customer mapping key");
        return { accountId, mode, moneiCustomerId, dateJoined };
      });
    },
    async save(
      installationId: string,
      scope: CustomerScope,
      mapping: CustomerMapping,
      previousCustomerId?: string,
    ) {
      try {
        await entity
          .build(PutItemCommand)
          .item({ ...getCustomerKey(installationId, scope), ...mapping })
          .options({
            condition:
              previousCustomerId === undefined
                ? { attr: "PK", exists: false }
                : { attr: "moneiCustomerId", eq: previousCustomerId },
          })
          .send();
        return "saved";
      } catch (error) {
        if (isWriteConflict(error)) return "conflict";
        throw error;
      }
    },
    async remove(installationId: string, scope: CustomerScope, expectedCustomerId: string) {
      try {
        await entity
          .build(DeleteItemCommand)
          .key(getCustomerKey(installationId, scope))
          .options({ condition: { attr: "moneiCustomerId", eq: expectedCustomerId } })
          .send();
      } catch (error) {
        if (!isWriteConflict(error)) throw error;
      }
    },
  };
}
