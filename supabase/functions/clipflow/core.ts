// Clipflow core: the connector (MCP over HTTP), the worker API and the review API.
// It only needs a SQL executor and a storage helper, so it runs the same in the
// Supabase edge function and in local tests.

export type Sql = (query: string, params?: unknown[]) => Promise<any[]>;
export type Storage = {
  signUpload(path: string): Promise<{ uploadUrl: string }>;
  publicUrl(path: string): string;
  remove(paths: string[]): Promise<void>;
};
export type Deps = { sql: Sql; storage: Storage; reviewPage?: string };

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, authorization, mcp-protocol-version, mcp-session-id, accept",
  "access-control-allow-methods": "POST, GET, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...CORS } });

// ---------- settings ----------

async function setting(sql: Sql, key: string, fallback = ""): Promise<string> {
  const r = await sql("select value from settings where key=$1", [key]);
  return r.length ? r[0].value : fallback;
}
async function putSetting(sql: Sql, key: string, value: string) {
  await sql("insert into settings (key, value) values ($1,$2) on conflict (key) do update set value=excluded.value", [key, value]);
}
async function trialDaysLeft(sql: Sql): Promise<number> {
  const installed = Number(await setting(sql, "installed_at", String(Date.now() / 1000)));
  const days = Number(await setting(sql, "trial_days", "7"));
  return Math.max(0, days - (Date.now() / 1000 - installed) / 86400);
}
/** True while new clips must wait for the owner's approval. Also ends the trial when its week is up. */
async function needsReview(sql: Sql): Promise<boolean> {
  let mode = await setting(sql, "mode", "trial");
  if (mode === "trial" && (await trialDaysLeft(sql)) <= 0) {
    mode = "auto";
    await putSetting(sql, "mode", "auto");
  }
  return mode !== "auto";
}

// ---------- shared helpers ----------

type Word = { w: string; s: number; e: number };

/** Group words into sentences. The Python worker uses the same rule, so sentence numbers match. */
export function sentences(words: Word[]) {
  const out: { i: number; s: number; e: number; text: string }[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (!cur.length) return;
    out.push({ i: out.length, s: cur[0].s, e: cur[cur.length - 1].e, text: cur.map((x) => x.w).join(" ") });
    cur = [];
  };
  for (const w of words) {
    cur.push(w);
    if (/[.!?]$/.test(w.w) || cur.length >= 40) flush();
  }
  flush();
  return out;
}

function clipView(c: any, storage: Storage) {
  return {
    id: c.id, status: c.status, campaign: c.campaign, hook: c.hook, caption: c.caption,
    seconds: Math.round(c.end_s - c.start_s), score: c.score, why: c.reason,
    video: c.purged ? null : storage.publicUrl(c.file), cover: c.purged || !c.cover ? null : storage.publicUrl(c.cover),
  };
}

async function decide(sql: Sql, ids: number[], status: "approved" | "rejected") {
  const rows = await sql(
    "update clips set status=$1, decided_at=now() where id in (select (jsonb_array_elements_text(($2::text)::jsonb))::int) and status in ('review','approved','rejected') returning id",
    [status, JSON.stringify(ids.map(Number))]);
  const done = rows.map((r) => r.id);
  return { [status]: done, skipped: ids.filter((i) => !done.includes(i)) };
}

async function statusReport(d: Deps) {
  const counts = await d.sql("select status, count(*)::int n from clips group by status");
  const src = await d.sql("select status, count(*)::int n from sources group by status");
  return {
    mode: await setting(d.sql, "mode"),
    new_clips_need_approval: await needsReview(d.sql),
    trial_days_left: Math.round((await trialDaysLeft(d.sql)) * 10) / 10,
    clips: Object.fromEntries(counts.map((r) => [r.status, r.n])),
    sources: Object.fromEntries(src.map((r) => [r.status, r.n])),
    channels: JSON.parse(await setting(d.sql, "channels", "{}")),
    slots: await setting(d.sql, "slots"), slot_timezone: await setting(d.sql, "slot_timezone"),
    review_page: d.reviewPage ?? ((await setting(d.sql, "review_page")) || null),
    worker_last_seen: (await setting(d.sql, "worker_seen")) || "never",
  };
}

// ---------- connector tools ----------

type Tool = { description: string; props: Record<string, unknown>; required?: string[]; run: (a: any, d: Deps) => Promise<unknown> };
const str = (description: string) => ({ type: "string", description });
const ids = { type: "array", items: { type: "integer" }, description: "Clip ids" };

export const TOOLS: Record<string, Tool> = {
  status: {
    description: "Overall state: mode, trial days left, queue counts, channels, posting slots, when the worker last ran.",
    props: {}, run: (_a, d) => statusReport(d),
  },
  add_campaign: {
    description: "Create or update a campaign. brief = the campaign's rules pasted from its page. hashtags = space separated. platforms = comma separated from tiktok,instagram,youtube,facebook.",
    props: { name: str("Campaign name"), brief: str("Campaign rules"), hashtags: str("Space separated hashtags"), platforms: str("Comma separated platforms") },
    required: ["name"],
    run: async (a, { sql }) => (await sql(
      `insert into campaigns (name, brief, hashtags, platforms) values ($1,$2,$3,$4)
       on conflict (name) do update set brief=excluded.brief, hashtags=excluded.hashtags, platforms=excluded.platforms, active=true
       returning *`, [a.name, a.brief ?? "", a.hashtags ?? "", a.platforms ?? "tiktok,instagram,youtube"]))[0],
  },
  list_campaigns: {
    description: "All campaigns with brief, hashtags and platforms.", props: {},
    run: (_a, { sql }) => sql("select * from campaigns order by id"),
  },
  stop_campaign: {
    description: "Stop posting clips for a campaign, for example when its budget runs out.",
    props: { name: str("Campaign name") }, required: ["name"],
    run: async (a, { sql }) => ({ stopped: (await sql("update campaigns set active=false where name=$1 returning id", [a.name])).length > 0 }),
  },
  add_source: {
    description: "Queue a long video (YouTube, Twitch or direct link) to be clipped for a campaign. The worker picks it up on its next hourly run.",
    props: { campaign: str("Campaign name"), url: str("Video link") }, required: ["campaign", "url"],
    run: async (a, { sql }) => {
      const c = await sql("select id from campaigns where name=$1", [a.campaign]);
      if (!c.length) return { error: `no campaign named ${a.campaign}. Create it with add_campaign first.` };
      if (!/^https:\/\//.test(a.url)) return { error: "url must start with https://" };
      const r = await sql("insert into sources (campaign_id, url) values ($1,$2) returning id, status", [c[0].id, a.url]);
      return { source_id: r[0].id, status: r[0].status };
    },
  },
  list_sources: {
    description: "Recent source videos and where each one is in the pipeline.",
    props: { limit: { type: "integer" } },
    run: (a, { sql }) => sql("select id, url, title, status, error, created_at from sources order by id desc limit $1", [a.limit ?? 20]),
  },
  sources_needing_picks: {
    description: "Sources that are transcribed and waiting for someone to choose the moments (used when the worker has no AI key). Returns the brief and numbered sentences with times.",
    props: {},
    run: async (_a, { sql }) => {
      const rows = await sql(
        `select s.id, s.title, s.words, k.name campaign, k.brief from sources s join campaigns k on k.id=s.campaign_id
         where s.status='needs_picks' order by s.id limit 1`);
      return rows.map((r) => ({
        source_id: r.id, title: r.title, campaign: r.campaign, brief: r.brief,
        rules: "Pick up to 5 clips of 20 to 59 seconds, each a run of consecutive sentences that stands alone. hook is at most 7 words shown on screen from the first frame.",
        sentences: sentences(r.words ?? []).map((s) => `${s.i} [${Math.round(s.s)}-${Math.round(s.e)}] ${s.text}`),
      }));
    },
  },
  submit_picks: {
    description: "Save the chosen moments for a source. Each pick: first and last sentence numbers, hook, caption, reason, score 1 to 10.",
    props: {
      source_id: { type: "integer" },
      picks: { type: "array", items: { type: "object", properties: {
        first: { type: "integer" }, last: { type: "integer" }, hook: { type: "string" }, caption: { type: "string" },
        reason: { type: "string" }, score: { type: "number" } }, required: ["first", "last", "hook", "caption"] } },
    },
    required: ["source_id", "picks"],
    run: async (a, { sql }) => {
      const r = await sql("update sources set picks=($1::text)::jsonb, status='picked', claimed_at=null where id=$2 and status='needs_picks' returning id",
        [JSON.stringify(a.picks), a.source_id]);
      return r.length ? { saved: a.picks.length, note: "the worker renders them on its next run" } : { error: "source is not waiting for picks" };
    },
  },
  list_clips: {
    description: "Clips by status: review, approved, rejected, posted or failed. Includes video links to watch.",
    props: { status: str("review, approved, rejected, posted or failed"), limit: { type: "integer" } },
    run: async (a, d) => (await d.sql(
      `select c.*, k.name campaign from clips c join campaigns k on k.id=c.campaign_id
       where c.status=$1 order by c.score desc, c.id limit $2`, [a.status ?? "review", a.limit ?? 20])).map((c) => clipView(c, d.storage)),
  },
  approve_clips: { description: "Approve clips so they post at the next slots.", props: { clip_ids: ids }, required: ["clip_ids"], run: (a, { sql }) => decide(sql, a.clip_ids, "approved") },
  reject_clips: { description: "Reject clips. They will never post.", props: { clip_ids: ids }, required: ["clip_ids"], run: (a, { sql }) => decide(sql, a.clip_ids, "rejected") },
  edit_clip: {
    description: "Change a clip's post caption before it goes out. The on screen hook is burned into the video and cannot be edited.",
    props: { clip_id: { type: "integer" }, caption: str("New caption") }, required: ["clip_id", "caption"],
    run: async (a, { sql }) => ({ updated: (await sql("update clips set caption=$1 where id=$2 and status in ('review','approved') returning id", [a.caption, a.clip_id])).length > 0 }),
  },
  set_mode: {
    description: "trial = approve everything for the first week then go automatic. review = always approve. auto = post without approval. paused = make clips but post nothing.",
    props: { mode: str("trial, review, auto or paused") }, required: ["mode"],
    run: async (a, d) => {
      if (!["trial", "review", "auto", "paused"].includes(a.mode)) return { error: "mode must be trial, review, auto or paused" };
      await putSetting(d.sql, "mode", a.mode);
      return statusReport(d);
    },
  },
  set_channels: {
    description: "Choose which Buffer channel id each platform posts to. Leave one out to skip that platform.",
    props: { tiktok: str("Buffer channel id"), instagram: str("Buffer channel id"), youtube: str("Buffer channel id"), facebook: str("Buffer channel id") },
    run: async (a, { sql }) => {
      const chosen = Object.fromEntries(["tiktok", "instagram", "youtube", "facebook"].filter((k) => a[k]).map((k) => [k, a[k]]));
      await putSetting(sql, "channels", JSON.stringify(chosen));
      return chosen;
    },
  },
  set_schedule: {
    description: "Daily posting times, comma separated in 24 hour HH:MM, and the timezone they are in.",
    props: { slots: str("For example 09:00,13:00,19:00"), timezone: str("IANA timezone, for example America/New_York") }, required: ["slots"],
    run: async (a, { sql }) => {
      const slots = String(a.slots).split(",").map((s) => s.trim()).filter(Boolean);
      if (!slots.length || slots.some((s) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(s))) return { error: "slots must look like 09:00,13:00" };
      await putSetting(sql, "slots", slots.join(","));
      if (a.timezone) await putSetting(sql, "slot_timezone", a.timezone);
      return { slots, timezone: await setting(sql, "slot_timezone") };
    },
  },
  post_log: {
    description: "What was sent where, with errors. Use it when submitting posted links to the campaign.",
    props: { limit: { type: "integer" } },
    run: (a, { sql }) => sql(
      `select p.clip_id, c.hook, k.name campaign, p.service, p.status, p.error, p.buffer_post_id, p.created_at
       from posts p join clips c on c.id=p.clip_id join campaigns k on k.id=c.campaign_id order by p.id desc limit $1`, [a.limit ?? 30]),
  },
};

async function rpc(msg: any, d: Deps): Promise<any | null> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  if (msg.method === "initialize") {
    return reply({
      protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} },
      serverInfo: { name: "clipflow", version: "2.0.0" },
      instructions: "Clipflow turns long videos into short vertical clips for paid clipping campaigns and posts them through Buffer. During the trial week every clip waits for the owner's approval.",
    });
  }
  if (msg.id === undefined) return null; // notification
  if (msg.method === "ping") return reply({});
  if (msg.method === "tools/list") {
    return reply({ tools: Object.entries(TOOLS).map(([name, t]) => ({
      name, description: t.description, inputSchema: { type: "object", properties: t.props, required: t.required ?? [] } })) });
  }
  if (msg.method === "tools/call") {
    const tool = TOOLS[msg.params?.name];
    if (!tool) return fail(-32602, `unknown tool ${msg.params?.name}`);
    const args = msg.params?.arguments ?? {};
    const missing = (tool.required ?? []).filter((k) => args[k] === undefined || args[k] === null);
    if (missing.length) return reply({ isError: true, content: [{ type: "text", text: `missing: ${missing.join(", ")}` }] });
    try {
      return reply({ content: [{ type: "text", text: JSON.stringify(await tool.run(args, d), null, 1) }] });
    } catch (e) {
      return reply({ isError: true, content: [{ type: "text", text: String((e as Error).message ?? e) }] });
    }
  }
  return fail(-32601, `method not found: ${msg.method}`);
}

// ---------- worker and review API ----------

function localNow(tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

const ACTIONS: Record<string, (b: any, d: Deps) => Promise<unknown>> = {
  // Worker: is there anything to do? Cheap call made before installing the heavy tools.
  async peek(_b, d) {
    await putSetting(d.sql, "worker_seen", new Date().toISOString());
    const job = await d.sql(
      `select count(*)::int n from sources where status in ('pending','picked')
       and (claimed_at is null or claimed_at < now() - interval '45 minutes')`);
    const due = await ACTIONS.due_post({}, d) as any;
    return { jobs: job[0].n, post_due: !!due.clip };
  },
  // Worker: claim the next source. stage is 'transcribe' (new) or 'render' (picks already chosen).
  async next_job(_b, { sql }) {
    const r = await sql(
      `update sources set claimed_at=now() where id = (
         select id from sources where status in ('pending','picked')
           and (claimed_at is null or claimed_at < now() - interval '45 minutes')
         order by (status='picked') desc, id limit 1 for update skip locked)
       returning id, url, status, words, picks, campaign_id`);
    if (!r.length) return { job: null };
    const s = r[0];
    const c = (await sql("select name, brief from campaigns where id=$1", [s.campaign_id]))[0];
    return { job: { source_id: s.id, url: s.url, stage: s.status === "picked" ? "render" : "transcribe",
      words: s.status === "picked" ? s.words : null, picks: s.picks, campaign: c.name, brief: c.brief } };
  },
  async save_transcript(b, { sql }) {
    await sql("update sources set words=($1::text)::jsonb, title=$2, status='needs_picks', claimed_at=null where id=$3",
      [JSON.stringify(b.words), String(b.title ?? "").slice(0, 300), b.source_id]);
    return { ok: true };
  },
  async upload_url(b, { storage }) {
    if (!/^[\w.-]+\.(mp4|jpg)$/.test(b.name ?? "")) throw new Error("bad file name");
    return { ...(await storage.signUpload(b.name)), public_url: storage.publicUrl(b.name) };
  },
  async add_clip(b, { sql }) {
    const src = (await sql("select campaign_id from sources where id=$1", [b.source_id]))[0];
    if (!src) throw new Error("unknown source");
    const status = (await needsReview(sql)) ? "review" : "approved";
    const r = await sql(
      `insert into clips (source_id, campaign_id, start_s, end_s, hook, caption, reason, score, file, cover, status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id, status`,
      [b.source_id, src.campaign_id, b.start, b.end, b.hook ?? "", b.caption ?? "", b.reason ?? "", b.score ?? 0, b.file, b.cover ?? "", status]);
    return r[0];
  },
  async source_done(b, { sql }) {
    await sql("update sources set status='done', title=coalesce(nullif($1,''), title), words=null, claimed_at=null where id=$2", [String(b.title ?? "").slice(0, 300), b.source_id]);
    return { ok: true };
  },
  async source_failed(b, { sql }) {
    await sql("update sources set status='failed', error=$1, claimed_at=null where id=$2", [String(b.error ?? "").slice(0, 500), b.source_id]);
    return { ok: true };
  },
  // Worker: is a posting slot due? A slot stays open for 3 hours so an hourly worker never misses it.
  async due_post(_b, d) {
    const { sql } = d;
    if ((await setting(sql, "mode")) === "paused") return { clip: null, why: "paused" };
    const channels = JSON.parse(await setting(sql, "channels", "{}"));
    if (!Object.keys(channels).length) return { clip: null, why: "no channels connected" };
    const now = localNow(await setting(sql, "slot_timezone", "America/New_York"));
    const used = (await sql("select slot from slots_used where day=$1", [now.day])).map((r) => r.slot);
    const slot = (await setting(sql, "slots", "")).split(",").filter(Boolean).find((s) => {
      const [h, m] = s.split(":").map(Number);
      return !used.includes(s) && now.minutes >= h * 60 + m && now.minutes < h * 60 + m + 180;
    });
    if (!slot) return { clip: null, why: "no slot due" };
    const c = await sql(
      `select c.*, k.name campaign, k.hashtags, k.platforms from clips c join campaigns k on k.id=c.campaign_id
       where c.status='approved' and k.active and not c.purged order by c.score desc, c.id limit 1`);
    if (!c.length) return { clip: null, why: "no approved clip waiting" };
    const clip = c[0];
    return { slot, day: now.day, channels, clip: { id: clip.id, hook: clip.hook, caption: clip.caption, campaign: clip.campaign,
      hashtags: clip.hashtags, platforms: clip.platforms, video_url: d.storage.publicUrl(clip.file) } };
  },
  async record_post(b, { sql }) {
    for (const r of b.results ?? []) {
      await sql("insert into posts (clip_id, service, channel_id, buffer_post_id, status, error) values ($1,$2,$3,$4,$5,$6)",
        [b.clip_id, r.service, r.channel_id ?? "", r.post_id ?? "", r.status, String(r.error ?? "").slice(0, 300)]);
    }
    const ok = (b.results ?? []).some((r: any) => r.status === "sent");
    await sql("update clips set status=$1, posted_at=now() where id=$2 and status='approved'", [ok ? "posted" : "failed", b.clip_id]);
    if (ok && b.slot && b.day) await sql("insert into slots_used (day, slot) values ($1,$2) on conflict do nothing", [b.day, b.slot]);
    return { ok };
  },
  // Worker: free storage. Files of clips posted 3+ days ago or rejected are deleted.
  async purge(_b, { sql, storage }) {
    const rows = await sql(
      `select id, file, cover from clips where not purged and
       ((status='posted' and posted_at < now() - interval '3 days') or (status in ('rejected','failed') and coalesce(decided_at, created_at) < now() - interval '1 day'))
       limit 50`);
    if (rows.length) {
      await storage.remove(rows.flatMap((r) => [r.file, r.cover].filter(Boolean)));
      await sql("update clips set purged=true where id in (select (jsonb_array_elements_text(($1::text)::jsonb))::int)", [JSON.stringify(rows.map((r) => r.id))]);
    }
    return { purged: rows.length };
  },
  // Review page
  async review_list(_b, d) {
    const rows = await d.sql(
      `select c.*, k.name campaign from clips c join campaigns k on k.id=c.campaign_id where c.status='review' order by c.score desc, c.id limit 50`);
    return { mode: await setting(d.sql, "mode"), clips: rows.map((c) => clipView(c, d.storage)) };
  },
  async decide(b, { sql }) {
    if (!["approved", "rejected"].includes(b.status)) throw new Error("status must be approved or rejected");
    return decide(sql, (b.clip_ids ?? []).map(Number), b.status);
  },
};

// ---------- entry point ----------

function sameSecret(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function handle(req: Request, d: Deps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const parts = new URL(req.url).pathname.split("/").filter(Boolean);
  const at = Math.max(parts.lastIndexOf("mcp"), parts.lastIndexOf("api"));
  if (at < 0) return json({ ok: true, service: "clipflow" });
  const [kind, secret, action] = parts.slice(at);
  if (!sameSecret(secret ?? "", await setting(d.sql, "connector_secret"))) return json({ error: "not found" }, 404);
  if (req.method !== "POST") return json({ error: "use POST" }, 405);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "invalid JSON" }, 400); }

  if (kind === "mcp") {
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => rpc(m, d)))).filter(Boolean);
      return out.length ? json(out) : new Response(null, { status: 202, headers: CORS });
    }
    const out = await rpc(body, d);
    return out ? json(out) : new Response(null, { status: 202, headers: CORS });
  }
  const fn = ACTIONS[action ?? ""];
  if (!fn) return json({ error: "unknown action" }, 404);
  try { return json(await fn(body ?? {}, d)); } catch (e) { return json({ error: String((e as Error).message ?? e) }, 400); }
}
