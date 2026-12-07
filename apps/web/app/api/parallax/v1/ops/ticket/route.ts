import { handler } from "@/lib/http";
import { issueOperation } from "@/lib/parallax/operations";

export const POST = handler(issueOperation);
