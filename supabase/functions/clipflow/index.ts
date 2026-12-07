// Supabase edge function entry. SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_DB_URL
// are provided by Supabase automatically, so no secrets have to be configured by hand.
import postgres from "npm:postgres@3.4.5";
import { createClient } from "npm:@supabase/supabase-js@2";
import { handle } from "./core.ts";

const BUCKET = "clips";
const url = Deno.env.get("SUPABASE_URL")!;
const pg = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 2, idle_timeout: 20 });
const supa = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const deps = {
  sql: (query: string, params: unknown[] = []) => pg.unsafe(query, params as any[]) as unknown as Promise<any[]>,
  storage: {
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
  },
  reviewPage: Deno.env.get("REVIEW_PAGE") ?? undefined,
};

Deno.serve((req) => handle(req, deps));
