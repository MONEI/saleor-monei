import { createHash } from "node:crypto";
import type { Monei } from "@monei-js/node-sdk";
import type { AuthData } from "@saleor/app-sdk/APL";
import { print } from "graphql";
import { z } from "zod";
import type { createSecrets } from "../crypto/secrets.ts";
import type { createConfigs } from "../db/configs.ts";
import { createCustomers, type CustomerScope } from "../db/customers.ts";
import { Deadline } from "../deadline.ts";
import { log } from "../log.ts";
import { readMoneiHttpStatus } from "../monei/errors.ts";
import { ReadCustomerIdentityDocument } from "../saleor/generated.ts";
import type { SaleorClient } from "../saleor/client.ts";
import { saleorId } from "../saleor/id.ts";

export const customerIdentity = z.object({
  id: saleorId,
  dateJoined: z.iso.datetime({ offset: true }),
});
type CustomerIdentity = z.infer<typeof customerIdentity>;
type CustomerContext = {
  installationId: string;
  scope: CustomerScope;
  user: CustomerIdentity;
  monei: Monei;
};

const customerQuery = print(ReadCustomerIdentityDocument);
const identityResponse = z.object({
  data: z.object({ user: customerIdentity.nullable() }),
  errors: z.array(z.unknown()).optional(),
});
const customerIdResponse = z.object({ id: z.string().min(1) });
const customerMethods = z.array(z.unknown());
const storedCard = z.object({
  id: z.string().min(1),
  sequence: z.literal(false),
  paymentMethod: z.object({
    method: z.literal("card"),
    card: z.object({
      brand: z.string().min(1),
      last4: z.string().regex(/^\d{4}$/),
      expiration: z.int().positive(),
    }),
  }),
});

function buildCustomerLogContext({ installationId, scope }: CustomerContext, moneiCustomerId?: string) {
  return { installationId, ...scope, moneiCustomerId };
}

function toStoredCard(method: z.infer<typeof storedCard>) {
  const { brand, last4, expiration } = method.paymentMethod.card;
  const date = new Date(expiration * 1_000);
  return {
    token: method.id,
    display: {
      id: createHash("sha256").update(method.id).digest("hex"),
      type: "card",
      name: `${brand} •••• ${last4}`,
      supportedPaymentFlows: ["INTERACTIVE"],
      creditCardInfo: {
        brand,
        lastDigits: last4,
        expMonth: date.getUTCMonth() + 1,
        expYear: date.getUTCFullYear(),
      },
    },
  };
}

async function readIdentity(saleor: SaleorClient, auth: AuthData, id: string, deadline: Deadline) {
  const response = await saleor.requestSaleor(auth, customerQuery, { id }, deadline);
  if (!response.ok) throw new Error("Saleor customer identity request failed");
  const result = identityResponse.parse(await response.json());
  if (result.errors?.length) throw new Error("Saleor refused the customer identity request");
  return result.data.user;
}

export function createCustomerService(
  mappings: ReturnType<typeof createCustomers>,
  configs: ReturnType<typeof createConfigs>,
  { decrypt }: ReturnType<typeof createSecrets>,
  saleor: SaleorClient,
) {
  async function removeCustomer(
    monei: Monei,
    ids: ReturnType<typeof buildCustomerLogContext>,
    id: string,
    deadline?: Deadline,
  ) {
    try {
      await monei.customers.delete(id, { signal: deadline?.createSignal() });
    } catch (error) {
      if (readMoneiHttpStatus(error) !== 404) throw error;
      log("debug", "customer_already_deleted", ids);
    }
  }

  async function cleanupCustomer(context: CustomerContext, id: string, deadline: Deadline) {
    try {
      await removeCustomer(context.monei, buildCustomerLogContext(context, id), id, deadline);
      return "deleted";
    } catch (error) {
      log("error", "created_customer_cleanup_failed", buildCustomerLogContext(context, id), error);
      return "failed";
    }
  }

  async function forgetCustomerId(context: CustomerContext, id: string) {
    try {
      await mappings.remove(context.installationId, context.scope, id);
    } catch (error) {
      log("error", "customer_mapping_remove_failed", buildCustomerLogContext(context, id), error);
    }
  }

  async function listCards(context: CustomerContext, deadline?: Deadline) {
    const { installationId, scope, user, monei } = context;
    if (!scope.accountId) {
      log("debug", "customer_account_unavailable", buildCustomerLogContext(context));
      return;
    }

    let moneiCustomerId: string | undefined;
    try {
      const mapping = await mappings.get(installationId, scope);
      if (!mapping) return;
      ({ moneiCustomerId } = mapping);
      if (mapping.dateJoined !== user.dateJoined) {
        log("critical", "customer_mapping_identity_changed", buildCustomerLogContext(context, moneiCustomerId));
        return;
      }

      const methods = customerMethods.parse(
        await monei.customers.listPaymentMethods(moneiCustomerId, { signal: deadline?.createSignal() }),
      );
      const cards = methods.flatMap((method) => {
        const parsed = storedCard.safeParse(method);
        return parsed.success ? [toStoredCard(parsed.data)] : [];
      });
      return { moneiCustomerId, cards };
    } catch (error) {
      log("error", "customer_card_list_failed", buildCustomerLogContext(context, moneiCustomerId), error);
      return;
    }
  }

  return {
    async getOrCreateCustomerId(
      context: CustomerContext,
      profile: { email?: string; name?: string; phone?: string },
      auth: AuthData,
      deadline: Deadline,
    ) {
      const { installationId, scope, user, monei } = context;
      if (!scope.accountId) {
        log("debug", "customer_account_unavailable", buildCustomerLogContext(context));
        return;
      }

      let id: string | undefined;
      const linkDeadline = new Deadline(deadline.remainingMs - 1_000);
      try {
        const previous = await mappings.get(installationId, scope);
        if (previous?.dateJoined === user.dateJoined) return previous.moneiCustomerId;
        if (previous) {
          log(
            "critical",
            "customer_mapping_identity_changed",
            buildCustomerLogContext(context, previous.moneiCustomerId),
          );
        }

        const { email, name, phone } = profile;
        ({ id } = customerIdResponse.parse(
          await monei.customers.create(
            {
              ...(email && { email }),
              ...(name && { name }),
              ...(phone && { phone }),
              metadata: { platform: "saleor", platformCustomerId: user.id },
            },
            { signal: linkDeadline.createSignal() },
          ),
        ));
        const mapping = await mappings.save(
          installationId,
          scope,
          { moneiCustomerId: id, dateJoined: user.dateJoined },
          previous?.moneiCustomerId,
        );
        if (mapping === "conflict") {
          const winner = await mappings.get(installationId, scope);
          await cleanupCustomer(context, id, deadline);
          if (winner?.dateJoined === user.dateJoined) return winner.moneiCustomerId;
          log("error", "customer_mapping_save_lost", buildCustomerLogContext(context, id));
          return;
        }

        const current = await readIdentity(saleor, auth, user.id, linkDeadline);
        if (current?.id === user.id && current.dateJoined === user.dateJoined) return id;
      } catch (error) {
        log("error", "customer_link_failed", buildCustomerLogContext(context, id), error);
      }
      if (id && (await cleanupCustomer(context, id, deadline)) === "deleted") {
        await forgetCustomerId(context, id);
      }
    },

    forgetCustomerId,

    async listStoredCards(context: CustomerContext) {
      const stored = await listCards(context);
      return stored?.cards.map(({ display }) => display) ?? [];
    },

    async resolveStoredCard(context: CustomerContext, id: string, deadline?: Deadline) {
      const stored = await listCards(context, deadline);
      const card = stored?.cards.find(({ display }) => display.id === id);
      if (stored && card) return { moneiCustomerId: stored.moneiCustomerId, token: card.token };
    },

    async deleteStoredCard(context: CustomerContext, id: string) {
      const stored = await listCards(context);
      const card = stored?.cards.find(({ display }) => display.id === id);
      if (!stored || !card) return "failed";
      try {
        await context.monei.customers.deletePaymentMethod(stored.moneiCustomerId, card.token);
      } catch (error) {
        const ids = buildCustomerLogContext(context, stored.moneiCustomerId);
        const status = readMoneiHttpStatus(error);
        if (status === 404) {
          log("debug", "customer_card_already_deleted", ids);
          return "deleted";
        }
        log(status === 409 ? "warning" : "error", "customer_card_delete_failed", ids, error);
        return "failed";
      }
      return "deleted";
    },

    async deleteCustomer(
      installationId: string,
      user: CustomerIdentity,
      getClientForKey: (key: string) => Monei,
    ) {
      const rows = await mappings.list(installationId, user.id);
      let configRows: ReturnType<typeof configs.list> | undefined;
      const outcomes = await Promise.all(
        rows.map(async ({ moneiCustomerId, accountId, mode, dateJoined }) => {
          const scope = { saleorUserId: user.id, accountId, mode };
          const ids = { installationId, ...scope, moneiCustomerId };
          if (dateJoined !== user.dateJoined) {
            log("error", "customer_delete_identity_changed", ids);
            return;
          }

          try {
            const allConfigs = await (configRows ??= configs.list(installationId, {
              includeDeleted: true,
            }).then((rows) => rows.sort(
              (first, second) => Number(first.deletedAt !== undefined) - Number(second.deletedAt !== undefined),
            )));
            const credentials = allConfigs
              .flatMap(({ credentials }) => {
                const credential = credentials[mode];
                return credential?.accountId === accountId && credential.key ? [credential] : [];
              });
            if (!credentials.length) {
              log("error", "customer_delete_credentials_unavailable", ids);
              return;
            }
            let refusal: unknown;
            for (const credential of credentials) {
              const monei = getClientForKey(await decrypt(credential.key));
              try {
                await removeCustomer(monei, ids, moneiCustomerId);
              } catch (error) {
                const status = readMoneiHttpStatus(error);
                if (status !== 401 && status !== 403) throw error;
                refusal = error;
                continue;
              }
              await mappings.remove(installationId, scope, moneiCustomerId);
              return;
            }
            log("error", "customer_delete_failed", ids, refusal);
          } catch (error) {
            log("error", "customer_delete_failed", ids, error);
            return "retry";
          }
        }),
      );
      return outcomes.includes("retry") ? "retry" : "done";
    },
  };
}

export type CustomerService = ReturnType<typeof createCustomerService>;
export type { CustomerContext };
