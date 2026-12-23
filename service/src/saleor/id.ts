import { z } from "zod";

// Saleor IDs become part of DynamoDB sort keys, which DynamoDB limits to 1,024 bytes.
export const saleorId = z.string().min(1).max(255);
