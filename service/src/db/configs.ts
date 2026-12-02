import {
  $set,
  ConditionCheck,
  Entity,
  GetItemCommand,
  item,
  list,
  map,
  number,
  PutTransaction,
  QueryCommand,
  string,
  UpdateTransaction,
} from "dynamodb-toolbox";
import type { InputValue } from "dynamodb-toolbox";
import { execute } from "dynamodb-toolbox/entity/actions/transactWrite";
import { paymentMethods } from "../monei/methods.ts";
import { type InstallationWriteCheck, getInstallationPartition } from "./installations.ts";
import type { AppTable } from "./table.ts";

export const modes = ["test", "live"] as const;
export type Mode = (typeof modes)[number];

const credential = map({ accountId: string(), key: string(), secret: string().optional() });
export const configAttributes = {
  name: string(),
  mode: string().enum(...modes),
  methods: list(string().enum(...paymentMethods)),
  orderIdPrefix: string(),
};
const configFields = item({
  ...configAttributes,
  credentials: map({ test: credential.optional(), live: credential.optional() }),
  connectAttemptId: string().optional(),
  connectSummary: string().optional(),
});

const configPrefix = "CONFIG#";
const activeConfig = {
  and: [
    { attr: "PK" as const, exists: true },
    { attr: "deletedAt" as const, exists: false },
  ],
};

function getConfigKey(installationId: string, configId: string) {
  return { PK: getInstallationPartition(installationId), SK: `${configPrefix}${configId}` };
}

export function createConfigs(table: AppTable) {
  const entity = new Entity({
    name: "Config",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      ...configFields.attributes,
      createdAt: number(),
      updatedAt: number(),
      deletedAt: number().optional(),
    }),
  });

  async function get(installationId: string, configId: string) {
    const { Item } = await entity
      .build(GetItemCommand)
      .key(getConfigKey(installationId, configId))
      .options({ consistent: true })
      .send();
    return Item;
  }

  return {
    buildActiveCheck(installationId: string, configId: string) {
      return entity
        .build(ConditionCheck)
        .key(getConfigKey(installationId, configId))
        .condition(activeConfig);
    },
    get,
    async getActive(installationId: string, configId: string) {
      const config = await get(installationId, configId);
      if (config?.deletedAt === undefined) return config;
    },
    async list(installationId: string, { includeDeleted: shouldIncludeDeleted = false } = {}) {
      const { Items = [] } = await table
        .build(QueryCommand)
        .entities(entity)
        .query({
          partition: getInstallationPartition(installationId),
          range: { beginsWith: configPrefix },
        })
        .options({ consistent: true, maxPages: Infinity })
        .send();
      return Items.filter((entry) => shouldIncludeDeleted || entry.deletedAt === undefined).map(
        ({ PK: _partition, SK, ...config }) => ({
          configId: SK.slice(configPrefix.length),
          ...config,
        }),
      );
    },
    async create(
      installationId: string,
      configId: string,
      fields: InputValue<typeof configFields>,
      check?: InstallationWriteCheck,
    ) {
      const now = Date.now();
      const put = entity
        .build(PutTransaction)
        .item({ ...fields, ...getConfigKey(installationId, configId), createdAt: now, updatedAt: now })
        .options({ condition: { attr: "PK", exists: false } });
      await execute(...(check ? [check, put] : [put]));
    },
    async update(
      installationId: string,
      configId: string,
      fields: Partial<InputValue<typeof configFields>>,
      check?: InstallationWriteCheck,
    ) {
      const update = entity
        .build(UpdateTransaction)
        .item({
          ...fields,
          ...getConfigKey(installationId, configId),
          credentials: fields.credentials && {
            test: fields.credentials.test && $set(fields.credentials.test),
            live: fields.credentials.live && $set(fields.credentials.live),
          },
          methods: fields.methods && $set(fields.methods),
          updatedAt: Date.now(),
        })
        .options({ condition: activeConfig });
      await execute(...(check ? [check, update] : [update]));
    },
    async softDelete(installationId: string, configId: string, check: InstallationWriteCheck) {
      const now = Date.now();
      const update = entity
        .build(UpdateTransaction)
        .item({ ...getConfigKey(installationId, configId), deletedAt: now, updatedAt: now })
        .options({ condition: activeConfig });
      await execute(check, update);
    },
  };
}
