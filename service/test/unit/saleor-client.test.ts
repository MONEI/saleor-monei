import { lookup, type LookupAddress } from "node:dns";
import { afterEach, expect, it, vi } from "vitest";
import { Deadline } from "../../src/deadline.ts";
import { createSaleorClient } from "../../src/saleor/client.ts";

vi.mock("node:dns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns")>()),
  lookup: vi.fn(),
}));

const saleor = createSaleorClient({ STAGE: "production", ALLOW_HTTP: false });

afterEach(() => vi.mocked(lookup).mockReset());

it.each([
  { host: "private.example.test", addresses: [{ address: "10.3.2.1", family: 4 }] },
  {
    host: "mixed.example.test",
    addresses: [{ address: "8.8.8.8", family: 4 }, { address: "fd00::1", family: 6 }],
  },
])("rejects a stored Saleor hostname at connection time when DNS returns a private address ($host)", async ({ host, addresses }) => {
  const lookupAll = vi.mocked(lookup as (
    host: string,
    options: { all: true },
    callback: (error: NodeJS.ErrnoException | null, results: LookupAddress[]) => void,
  ) => void);
  lookupAll.mockImplementation((_host, _options, callback) => callback(null, addresses));

  await expect(saleor.requestSaleor(
    { saleorApiUrl: `https://${host}/graphql/`, token: "fixture" },
    "{ app { id } }",
    undefined,
    new Deadline(),
  )).rejects.toMatchObject({ cause: { message: "Saleor host must resolve to public addresses" } });
  expect(lookup).toHaveBeenCalledWith(host, { all: true }, expect.any(Function));
});

it("rejects a private IP literal even when it came from an existing registration", async () => {
  await expect(saleor.requestSaleor(
    { saleorApiUrl: "https://127.0.0.1/graphql/", token: "fixture" },
    "{ app { id } }",
    undefined,
    new Deadline(),
  )).rejects.toThrow("Saleor URL is not allowed");
});

it("limits the local HTTP exception to its configured GraphQL and JWKS URLs", () => {
  const local = createSaleorClient({
    STAGE: "local",
    ALLOW_HTTP: true,
    LOCAL_SALEOR_API_URL: "http://127.0.0.1:8000/graphql/",
  });

  expect(local.getAllowedUrl("http://127.0.0.1:8000/graphql/")?.href).toBe(
    "http://127.0.0.1:8000/graphql/",
  );
  expect(local.getAllowedUrl("http://127.0.0.1:8000/.well-known/jwks.json")?.href).toBe(
    "http://127.0.0.1:8000/.well-known/jwks.json",
  );
  expect(local.getAllowedUrl("http://127.0.0.1:8000/admin/")).toBeUndefined();
  expect(local.getAllowedUrl("http://127.0.0.1:8001/graphql/")).toBeUndefined();
  expect(createSaleorClient({ STAGE: "local", ALLOW_HTTP: true })
    .getAllowedUrl("http://127.0.0.1:8000/graphql/")).toBeUndefined();
});
