import type { Monei } from "@monei-js/node-sdk";
import { z } from "zod";

const allowedMethods = z.object({ accountId: z.string().min(1), livemode: z.boolean() });

export async function readCredentialAccount(client: Monei) {
  return allowedMethods.parse(await client.paymentMethods.getAllowed());
}
