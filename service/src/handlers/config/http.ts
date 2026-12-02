import type { z } from "zod";

export function respondJson(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}

export function fail(status: number, error: string) {
  return respondJson({ error }, status);
}

export async function readBody<Schema extends z.ZodType>(request: Request, schema: Schema) {
  return schema.safeParse(await request.json().catch(() => undefined)).data;
}
