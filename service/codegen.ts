import type { CodegenConfig } from "@graphql-codegen/cli";

const config: CodegenConfig = {
  // Saleor 3.23.50
  schema:
    "https://raw.githubusercontent.com/saleor/saleor/441357f16bac9cf38005b9447508a7cdfb80cc72/saleor/graphql/schema.graphql",
  documents: ["src/saleor/subscriptions/*.graphql", "src/saleor/*.graphql"],
  generates: {
    "src/saleor/generated.ts": {
      plugins: ["typescript-operations", "typed-document-node"],
      config: {
        arrayInputCoercion: false,
        enumType: "string-literal",
        flattenGeneratedTypes: true,
        skipTypename: true,
        useTypeImports: true,
        defaultScalarType: "unknown",
        scalars: { DateTime: "string", PositiveDecimal: "number" },
      },
    },
  },
};

export default config;
