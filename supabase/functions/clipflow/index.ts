// Supabase edge function entry. SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_DB_URL
// are provided by Supabase automatically, so no secrets have to be configured by hand.
import postgres from "npm:postgres@3.4.5";
import { createClient } from "npm:@supabase/supabase-js@2";
import { handle } from "./core.ts";
import { verifyGithubOidc } from "./oidc.ts";

const BUCKET = "clips";
// The only repository whose GitHub Actions jobs may act as the worker.
const WORKER_REPO = Deno.env.get("WORKER_REPO") ?? "Mohsin-Azam-khan/clipflow";
const WORKER_ACTIONS = ["peek", "next_job", "save_transcript", "upload_url", "add_clip", "source_done", "source_failed", "due_post", "record_post", "purge"];
const url = Deno.env.get("SUPABASE_URL")!;
const supa = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const storage = {
  async signUpload(path: string) {
    const { data, error } = await supa.storage.from(BUCKET).createSignedUploadUrl(path, { upsert: true });
    if (error) throw new Error(error.message);
    return { uploadUrl: data.signedUrl };
  },
  publicUrl: (path: string) => `${url}/storage/v1/object/public/${BUCKET}/${path}`,
  async remove(paths: string[]) {
    const { error } = await supa.storage.from(BUCKET).remove(paths);
    if (error) throw new Error(error.message);
  },
};

const deny = (message: string) =>
  new Response(JSON.stringify({ error: message }), { status: 401, headers: { "content-type": "application/json" } });

async function route(req: Request, deps: Parameters<typeof handle>[1]): Promise<Response> {
  // Worker route: /api/oidc/<action>, authenticated by a GitHub Actions identity token.
  const u = new URL(req.url);
  const m = u.pathname.match(/\/api\/oidc\/([\w-]+)$/);
  if (m) {
    if (!WORKER_ACTIONS.includes(m[1])) return deny("not a worker action");
    try {
      await verifyGithubOidc(req.headers.get("x-github-oidc") ?? "", { audience: "clipflow", repository: WORKER_REPO });
    } catch (e) {
      return deny("unauthorized: " + String((e as Error).message ?? e));
    }
    const secret = (await deps.sql("select value from settings where key='connector_secret'"))[0].value;
    u.pathname = u.pathname.replace(/\/api\/oidc\//, `/api/${secret}/`);
    return handle(new Request(u.toString(), { method: req.method, headers: { "content-type": "application/json" }, body: await req.text() }), deps);
  }
  return handle(req, deps);
}

Deno.serve(async (req) => {
  // A fresh database connection per request. A connection kept between requests goes stale
  // while the function sleeps, and the next request then hangs on it.
  const pg = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1, connect_timeout: 10 });
  const deps = {
    sql: (query: string, params: unknown[] = []) => pg.unsafe(query, params as any[]) as unknown as Promise<any[]>,
    storage,
    reviewPage: Deno.env.get("REVIEW_PAGE") ?? undefined,
  };
  try {
    return await route(req, deps);
  } catch (e) {
    return new Response(JSON.stringify({ error: "service error: " + String((e as Error).message ?? e) }), { status: 500, headers: { "content-type": "application/json" } });
  } finally {
    await pg.end({ timeout: 1 }).catch(() => {});
  }
});
