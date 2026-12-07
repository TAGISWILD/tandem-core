import { handler } from "@/lib/http";
import { syncRead } from "@/lib/parallax/sync";

export const GET = handler((req) => syncRead(req, false));
