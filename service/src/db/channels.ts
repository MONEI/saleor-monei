import {
  DeleteTransaction,
  Entity,
  GetItemCommand,
  item,
  PutTransaction,
  QueryCommand,
  string,
} from "dynamodb-toolbox";
import { execute } from "dynamodb-toolbox/entity/actions/transactWrite";
import type { createConfigs } from "./configs.ts";
import { type InstallationWriteCheck, getInstallationPartition } from "./installations.ts";
import type { AppTable } from "./table.ts";

const channelPrefix = "CHANNEL#";
function getChannelKey(installationId: string, channelId: string) {
  return { PK: getInstallationPartition(installationId), SK: `${channelPrefix}${channelId}` };
}

export function createChannels(
  table: AppTable,
  configs: Pick<ReturnType<typeof createConfigs>, "buildActiveCheck">,
) {
  const entity = new Entity({
    name: "Channel",
    table,
    timestamps: false,
    schema: item({ PK: string().key(), SK: string().key(), configId: string() }),
  });

  return {
    async get(installationId: string, channelId: string) {
      const { Item } = await entity
        .build(GetItemCommand)
        .key(getChannelKey(installationId, channelId))
        .options({ consistent: true })
        .send();
      return Item?.configId;
    },
    async list(installationId: string) {
      const { Items = [] } = await table
        .build(QueryCommand)
        .entities(entity)
        .query({
          partition: getInstallationPartition(installationId),
          range: { beginsWith: channelPrefix },
        })
        .options({ consistent: true, maxPages: Infinity })
        .send();
      return Items.map(({ SK, configId }) => ({
        channelId: SK.slice(channelPrefix.length),
        configId,
      }));
    },
    async set(
      installationId: string,
      channelId: string,
      configId: string,
      check?: InstallationWriteCheck,
    ) {
      await execute(
        ...(check ? [check] : []),
        configs.buildActiveCheck(installationId, configId),
        entity.build(PutTransaction).item({ ...getChannelKey(installationId, channelId), configId }),
      );
    },
    async remove(
      installationId: string,
      channelId: string,
      configId: string,
      check: InstallationWriteCheck,
    ) {
      const remove = entity
        .build(DeleteTransaction)
        .key(getChannelKey(installationId, channelId))
        .options({ condition: { attr: "configId", eq: configId } });
      await execute(check, remove);
    },
  };
}
