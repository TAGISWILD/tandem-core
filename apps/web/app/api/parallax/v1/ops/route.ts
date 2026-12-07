import { handler } from "@/lib/http";
import { applyOperation } from "@/lib/parallax/operations";

export const POST = handler(applyOperation);
