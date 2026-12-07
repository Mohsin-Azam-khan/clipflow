// Runs the connector core against a real Postgres (PGlite, in memory).
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { handle } from "../supabase/functions/clipflow/core.ts";

const db = new PGlite();
await db.exec(readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8"));
await db.query("insert into settings values ('connector_secret','s3cret')");
const removed = [];
const deps = {
  sql: async (q, p = []) => (await db.query(q, p)).rows,
  storage: { signUpload: async (p) => ({ uploadUrl: `https://up/${p}?token=t` }), publicUrl: (p) => `https://pub/${p}`, remove: async (p) => { removed.push(...p); } },
  reviewPage: "https://review.example/#s3cret",
};
const post = async (path, body) => { const r = await handle(new Request(`https://x.supabase.co/functions/v1/clipflow/${path}`, { method: "POST", body: JSON.stringify(body) }), deps); return [r.status, r.status === 202 ? null : await r.json()]; };
let n = 0;
const tool = async (name, args = {}) => { const [st, b] = await post("mcp/s3cret", { jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } }); assert.equal(st, 200); assert.ok(!b.error, JSON.stringify(b.error)); return [JSON.parse(b.result.content[0].text.startsWith("missing") ? JSON.stringify({ missing: true }) : b.result.content[0].text), b.result.isError]; };
const api = async (action, body = {}) => { const [st, b] = await post(`api/s3cret/${action}`, body); return [st, b]; };

// auth and protocol
assert.equal((await post("mcp/wrong", {}))[0], 404);
assert.equal((await post("api/wrong/peek", {}))[0], 404);
assert.equal((await handle(new Request("https://x/functions/v1/clipflow/mcp/s3cret"), deps)).status, 405);
let [st, init] = await post("mcp/s3cret", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
assert.equal(init.result.serverInfo.name, "clipflow");
assert.equal((await post("mcp/s3cret", { jsonrpc: "2.0", method: "notifications/initialized" }))[0], 202);
const [, list] = await post("mcp/s3cret", { jsonrpc: "2.0", id: 2, method: "tools/list" });
console.log("tools:", list.result.tools.length, list.result.tools.map((t) => t.name).join(" "));
assert.equal((await tool("add_source", { campaign: "x" }))[1], true); // missing url

// campaign + source
const [camp] = await tool("add_campaign", { name: "Demo", brief: "No swearing", hashtags: "business money" });
assert.equal(camp.platforms, "tiktok,instagram,youtube");
assert.ok((await tool("add_source", { campaign: "Nope", url: "https://a" }))[0].error);
assert.ok((await tool("add_source", { campaign: "Demo", url: "ftp://a" }))[0].error);
const [src] = await tool("add_source", { campaign: "Demo", url: "https://youtu.be/abc" });
assert.equal(src.status, "pending");

// worker: peek, claim, transcript, picks by connector
assert.deepEqual((await api("peek"))[1], { jobs: 1, post_due: false });
let [, job] = await api("next_job");
assert.equal(job.job.stage, "transcribe"); assert.equal(job.job.brief, "No swearing");
assert.equal((await api("next_job"))[1].job, null, "claimed job is not handed out twice");
const words = "This is the first sentence. Here is a second one that ends! And a third?".split(" ").map((w, i) => ({ w, s: i, e: i + 0.5 }));
await api("save_transcript", { source_id: src.source_id, words, title: "Episode 1" });
const [need] = await tool("sources_needing_picks");
assert.equal(need[0].sentences.length, 3); console.log("sentences:", need[0].sentences);
assert.ok((await tool("submit_picks", { source_id: 999, picks: [] }))[0].error);
assert.equal((await tool("submit_picks", { source_id: src.source_id, picks: [{ first: 0, last: 2, hook: "Hook", caption: "Cap", score: 8 }] }))[0].saved, 1);
[, job] = await api("next_job");
assert.equal(job.job.stage, "render"); assert.equal(job.job.picks[0].hook, "Hook"); assert.equal(job.job.words.length, words.length);

// upload + clips (trial => review)
assert.equal((await api("upload_url", { name: "../evil.mp4" }))[0], 400);
assert.equal((await api("upload_url", { name: "clip_1_0.mp4" }))[1].public_url, "https://pub/clip_1_0.mp4");
const [, c1] = await api("add_clip", { source_id: src.source_id, start: 0, end: 30, hook: "Hook A", caption: "Cap A", score: 9, file: "a.mp4", cover: "a.jpg" });
const [, c2] = await api("add_clip", { source_id: src.source_id, start: 40, end: 70, hook: "Hook B", caption: "Cap B", score: 5, file: "b.mp4", cover: "b.jpg" });
assert.equal(c1.status, "review");
await api("source_done", { source_id: src.source_id, title: "" });
assert.equal((await db.query("select title, status, words from sources")).rows[0].title, "Episode 1");

// review page API + connector approvals
assert.equal((await api("review_list"))[1].clips.length, 2);
assert.deepEqual((await api("decide", { clip_ids: [c2.id], status: "rejected" }))[1], { rejected: [c2.id], skipped: [] });
assert.equal((await api("decide", { clip_ids: [c2.id], status: "bogus" }))[0], 400);
assert.deepEqual((await tool("approve_clips", { clip_ids: [c1.id, 77] }))[0], { approved: [c1.id], skipped: [77] });
assert.equal((await tool("list_clips", { status: "approved" }))[0][0].video, "https://pub/a.mp4");

// posting: needs channels, a due slot, not paused
assert.equal((await api("due_post"))[1].why, "no channels connected");
await tool("set_channels", { tiktok: "chan1", youtube: "chan2" });
await tool("set_schedule", { slots: "00:00,03:00,06:00,09:00,12:00,15:00,18:00,21:00", timezone: "America/New_York" }); // always one due
assert.ok((await tool("set_schedule", { slots: "9am" }))[0].error);
let [, due] = await api("due_post");
assert.equal(due.clip.id, c1.id); assert.equal(due.clip.video_url, "https://pub/a.mp4"); assert.equal(due.channels.tiktok, "chan1");
await tool("set_mode", { mode: "paused" }); assert.equal((await api("due_post"))[1].why, "paused"); await tool("set_mode", { mode: "trial" });
await api("record_post", { clip_id: c1.id, slot: due.slot, day: due.day, results: [{ service: "tiktok", channel_id: "chan1", post_id: "p1", status: "sent" }, { service: "youtube", channel_id: "chan2", status: "failed", error: "boom" }] });
assert.equal((await tool("list_clips", { status: "posted" }))[0].length, 1);
assert.equal((await tool("post_log"))[0].length, 2);
assert.notEqual((await api("due_post"))[1].slot, due.slot, "used slot is not offered again");

// trial ends => auto approve; purge old files
await db.query("update settings set value = (extract(epoch from now()) - 8*86400)::text where key='installed_at'");
const [, c3] = await api("add_clip", { source_id: src.source_id, start: 0, end: 30, file: "c.mp4" });
assert.equal(c3.status, "approved"); assert.equal((await tool("status"))[0].mode, "auto");
await db.query("update clips set posted_at = now() - interval '4 days' where status='posted'; ");
await db.query("update clips set decided_at = now() - interval '2 days' where status='rejected'");
assert.equal((await api("purge"))[1].purged, 2); assert.deepEqual(removed.sort(), ["a.jpg", "a.mp4", "b.jpg", "b.mp4"]);
assert.equal((await tool("list_clips", { status: "posted" }))[0][0].video, null);
console.log("status:", JSON.stringify((await tool("status"))[0]));
console.log("ALL CORE TESTS PASSED");
