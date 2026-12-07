import { handler } from "@/lib/http";
import { publicationById } from "@/lib/parallax/projections";

export async function GET(req: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  return handler((request) => publicationById(request, id))(req);
}
