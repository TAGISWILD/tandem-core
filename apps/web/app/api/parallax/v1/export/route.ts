import { handler } from "@/lib/http";
import { publicationPage } from "@/lib/parallax/projections";

export const GET = handler((req) => publicationPage(req, "export"));
