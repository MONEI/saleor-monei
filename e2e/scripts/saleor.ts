type Credentials = { email: string; password: string };
type Variables = Record<string, unknown>;
type GraphQLResult<T> = { data?: T; errors?: unknown[] };
type MutationError = { code: string; field: string | null };

export function saleorClient(apiUrl: string, token?: string) {
  return async function graphql<T>(query: string, variables?: Variables): Promise<T> {
    const operation = /^(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "GraphQL request";
    const headers = new Headers({ "content-type": "application/json" });
    if (token) headers.set("authorization", `Bearer ${token}`);

    const response = await fetch(apiUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => {
      throw new Error(`Could not reach Saleor for ${operation}`);
    });

    if (!response.ok) throw new Error(`Saleor ${operation} returned HTTP ${response.status}`);
    const result = (await response.json()) as GraphQLResult<T>;
    if (result.errors?.length || !result.data) {
      throw new Error(`Saleor rejected the ${operation} GraphQL operation`);
    }
    return result.data;
  };
}

export function requireMutationSuccess<T extends { errors: MutationError[] }>(
  operation: string,
  result: T,
): T {
  if (result.errors.length) {
    const errors = result.errors.map(({ code, field }) => (field ? `${code} (${field})` : code));
    throw new Error(`Saleor ${operation} failed with ${errors.join(", ")}`);
  }
  return result;
}

export async function loginSession(apiUrl: string, credentials: Credentials) {
  const graphql = saleorClient(apiUrl);
  const { tokenCreate } = await graphql<{
    tokenCreate: { token: string | null; refreshToken: string | null; errors: MutationError[] };
  }>(
    `mutation Login($email: String!, $password: String!) {
      tokenCreate(email: $email, password: $password) { token refreshToken errors { code field } }
    }`,
    credentials,
  );
  requireMutationSuccess("tokenCreate", tokenCreate);
  if (!tokenCreate.token) throw new Error("Saleor login did not return a token");
  return { token: tokenCreate.token, refreshToken: tokenCreate.refreshToken };
}

export function saleorMutation(graphql: ReturnType<typeof saleorClient>) {
  return async function mutate<T>(
    field: string,
    inputType: string,
    input: Variables | Variables[],
    selection: string,
    id?: string,
  ): Promise<T> {
    const idVariable = id ? ", $id: ID!" : "";
    const idArgument = id ? ", id: $id" : "";
    const result = await graphql<Record<string, T & { errors: MutationError[] }>>(
      `mutation ${field}($input: ${inputType}!${idVariable}) {
        ${field}(input: $input${idArgument}) { errors { field code } ${selection} }
      }`,
      { input, id },
    );
    return requireMutationSuccess(field, result[field]);
  };
}
