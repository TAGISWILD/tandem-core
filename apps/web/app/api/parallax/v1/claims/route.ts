import { handler } from "@/lib/http";
import { claimRead, claimWrite } from "@/lib/parallax/claims";

export const GET = handler(claimRead);
export const PUT = handler(claimWrite);
