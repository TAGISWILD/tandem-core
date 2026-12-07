import { installScript } from "@/lib/install/script";

export const dynamic = "force-dynamic";

export function GET(): Response {
  return installScript("install.ps1");
}
