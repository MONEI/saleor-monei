import { z } from "zod";
import { modes } from "../../db/configs.ts";
import { paymentMethods } from "../../monei/methods.ts";
import { orderIdPrefix } from "../../orderId.ts";

export const configFields = z.strictObject({
  name: z.string().trim().min(1).max(100),
  mode: z.enum(modes),
  methods: z
    .array(z.enum(paymentMethods))
    .max(paymentMethods.length)
    .refine((methods) => new Set(methods).size === methods.length),
  orderIdPrefix,
});

export type ConfigFields = z.infer<typeof configFields>;
