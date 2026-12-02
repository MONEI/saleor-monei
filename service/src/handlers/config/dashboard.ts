import type { APL } from "@saleor/app-sdk/APL";
import type { createInstallations } from "../../db/installations.ts";
import { getDashboardInstallation } from "../../saleor/jwt.ts";
import { fail } from "./http.ts";

export async function requireDashboardInstallation(
  request: Request,
  apl: APL,
  installations: ReturnType<typeof createInstallations>,
  { allowUnconfirmed: canAccessUnconfirmed = false }: { allowUnconfirmed?: boolean } = {},
) {
  const dashboard = await getDashboardInstallation(request, apl, installations);
  if (!dashboard) return fail(401, "A dashboard session with Manage apps is required.");
  if (dashboard.installation.needsConfirmation && !canAccessUnconfirmed) {
    return fail(409, "Confirm or delete the existing configurations first.");
  }
  return dashboard;
}
