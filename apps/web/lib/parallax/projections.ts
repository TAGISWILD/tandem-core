import { tx } from "@/lib/db";
import { HttpError, json } from "@/lib/http";
import { sha256 } from "@/lib/secrets";

type Projection = {
  publication_id: string;
  revision_id: string;
  fields: Record<string, string | number | boolean | null>;
  snippet?: string;
};

type ProjectionPage = {
  access_generation: string;
  total: number;
  projections: Projection[];
};

type ReadOptions = {
  id?: string;
  query?: string;
  titleOnly?: boolean;
  limit: number;
  offset: number;
};

async function read(req: Request, options: ReadOptions): Promise<ProjectionPage> {
  const bearer = /^Bearer ([^\s,]+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!bearer) throw new HttpError(401, "unauthorised", "Publication read requires a Tandem CLI session.");
  const readOnce = () => tx(async (db) => {
    const result = await db.query<{ page: ProjectionPage | null }>(
      "SELECT parallax.read_projections($1, $2, $3, $4, $5, $6) AS page",
      [sha256(bearer[1]), options.id ?? null, options.query ?? null, options.titleOnly ?? false,
        options.limit, options.offset],
    );
    const page = result.rows[0]?.page;
    if (!page) throw new HttpError(401, "unauthorised", "Publication read requires a Tandem CLI session.");
    return page;
  }, { repeatableRead: true });

  try {
    return await readOnce();
  } catch (err) {
    // Tandem's verifier occasionally writes last_used_at. If concurrent
    // verification wins, retry the entire snapshot with current authorization.
    if ((err as { code?: string } | null)?.code !== "40001") throw err;
    return readOnce();
  }
}

function pageNumber(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null) return fallback;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new HttpError(400, "invalid_page", "Invalid publication page parameters.");
  }
  return parsed;
}

export async function publicationPage(req: Request, mode: "list" | "search" | "export"): Promise<Response> {
  const params = new URL(req.url).searchParams;
  const options: ReadOptions = {
    limit: pageNumber(params.get("limit"), 50, 1, 100),
    offset: pageNumber(params.get("offset"), 0, 0, 2_147_483_647),
  };
  if (mode === "search") {
    const query = params.get("q")?.trim();
    const titleOnly = params.get("title_only") ?? "false";
    if (!query || Array.from(query).length > 200 || query.includes("\0")
        || !["true", "false"].includes(titleOnly)) {
      throw new HttpError(400, "invalid_search", "Specify a search query of 1 to 200 characters.");
    }
    options.query = query;
    options.titleOnly = titleOnly === "true";
  }
  const page = await read(req, options);
  return mode === "export"
    ? json(page, { headers: { "content-disposition": 'attachment; filename="parallax-publications.json"' } })
    : json(page);
}

export async function publicationById(req: Request, id: string): Promise<Response> {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    throw new HttpError(404, "not_found", "Publication not found.");
  }
  const page = await read(req, { id, limit: 1, offset: 0 });
  const projection = page.projections[0];
  if (!projection) throw new HttpError(404, "not_found", "Publication not found.");
  return json({ ...projection, access_generation: page.access_generation });
}
