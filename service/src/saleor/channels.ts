import { z } from "zod";
import { Deadline } from "../deadline.ts";
import type { SaleorAuth, SaleorClient } from "./client.ts";

const channelsResponse = z.object({
  data: z.object({
    channels: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        slug: z.string(),
      }),
    ),
  }),
  errors: z.array(z.unknown()).optional(),
});

export async function readChannels(saleor: SaleorClient, auth: SaleorAuth) {
  const response = await saleor.requestSaleor(
    auth,
    "query ConfigChannels { channels { id name slug } }",
    undefined,
    new Deadline(),
  );
  if (!response.ok) throw new Error("Channel request failed");
  const result = channelsResponse.parse(await response.json());
  if (result.errors?.length) throw new Error("Saleor refused to list channels");
  return result.data.channels;
}
