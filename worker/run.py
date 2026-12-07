"""Clipflow worker. Runs on a schedule (GitHub Actions): makes clips for queued sources and posts
approved clips at the daily slots.

  python run.py peek   -> prints work=true/false (cheap; used to skip installing the heavy tools)
  python run.py post   -> posts a due clip through Buffer (needs no video tools)
  python run.py clips  -> processes up to MAX_JOBS queued sources
"""
import json
import os
import sys
import time
import traceback
import urllib.error
import urllib.request
from pathlib import Path

API = os.environ.get("CLIPFLOW_URL", "").rstrip("/")       # https://<ref>.supabase.co/functions/v1/clipflow
SECRET = os.environ.get("CLIPFLOW_SECRET", "")           # optional; GitHub Actions signs in with its identity token
BUFFER_KEY = os.environ.get("BUFFER_API_KEY", "")
MAX_JOBS = int(os.environ.get("MAX_JOBS", "2"))


def http(url, body=None, headers=None, method=None, timeout=120):
    data = body if isinstance(body, (bytes, type(None))) else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method or ("POST" if data is not None else "GET"),
                                 headers={"content-type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        where = url.split("?")[0]
        if SECRET:
            where = where.replace(SECRET, "***")
        raise RuntimeError(f"HTTP {e.code} from {where}: {e.read()[:300]!r}") from None
    return json.loads(raw) if raw else {}


_oidc = {"token": "", "at": 0.0}


def oidc_token() -> str:
    """GitHub Actions identity token (valid a few minutes, so it is refreshed every 2 minutes)."""
    url, bearer = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL"), os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN")
    if not url or not bearer:
        return ""
    if time.time() - _oidc["at"] > 120:
        _oidc["token"] = http(f"{url}&audience=clipflow", headers={"Authorization": f"Bearer {bearer}"})["value"]
        _oidc["at"] = time.time()
    return _oidc["token"]


def api(action, body=None, tries=3):
    """Call the service. A slow or dropped response is retried, since the service can be slow to wake."""
    for attempt in range(tries):
        try:
            if SECRET:
                return http(f"{API}/api/{SECRET}/{action}", body or {}, timeout=40)
            return http(f"{API}/api/oidc/{action}", body or {}, headers={"x-github-oidc": oidc_token()}, timeout=40)
        except (TimeoutError, urllib.error.URLError, ConnectionError) as e:
            if attempt == tries - 1:
                raise
            print(f"api {action}: {type(e).__name__}, retrying")
            time.sleep(3 * (attempt + 1))


def configured() -> bool:
    return bool(API and (SECRET or os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL")))


# ---------- posting through Buffer ----------

class Enum:
    def __init__(self, name):
        self.name = name


def gql(v) -> str:
    """Python value -> GraphQL input literal."""
    if isinstance(v, Enum):
        return v.name
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return str(v)
    if isinstance(v, str):
        return json.dumps(v, ensure_ascii=False)
    if isinstance(v, list):
        return "[" + ", ".join(gql(x) for x in v) + "]"
    if isinstance(v, dict):
        return "{" + ", ".join(f"{k}: {gql(x)}" for k, x in v.items()) + "}"
    raise TypeError(type(v))


def metadata_for(service: str, title: str) -> dict:
    return {
        "instagram": {"instagram": {"type": Enum("reel"), "shouldShareToFeed": True}},
        "facebook": {"facebook": {"type": Enum("reel")}},
        "youtube": {"youtube": {"type": Enum("short"), "title": title[:95], "categoryId": "22"}},
        "tiktok": {"tiktok": {"title": title[:95]}},
    }.get(service, {})


def post_text(clip: dict, service: str) -> str:
    tags = " ".join(t if t.startswith("#") else f"#{t}" for t in (clip.get("hashtags") or "").split())
    if service == "youtube":
        tags = (tags + " #shorts").strip()
    return f"{clip['caption'] or clip['hook']}\n\n{tags}".strip()


def buffer_mutation(clip: dict, service: str, channel_id: str) -> str:
    payload = {
        "text": post_text(clip, service), "channelId": channel_id,
        "schedulingType": Enum("automatic"), "mode": Enum("shareNow"),
        "assets": [{"video": {"url": clip["video_url"], "metadata": {"thumbnailOffset": 0}}}],
        "metadata": metadata_for(service, clip["hook"] or clip["caption"]),
    }
    return ("mutation { createPost(input: " + gql(payload) + ") { "
            "... on PostActionSuccess { post { id } } ... on MutationError { message } } }")


def post_due():
    due = api("due_post")
    clip = due.get("clip")
    if not clip:
        print("post:", due.get("why"))
        return
    if not BUFFER_KEY:
        print("post: a clip is due but BUFFER_API_KEY is not set")
        return
    allowed = set(clip["platforms"].split(","))
    results = []
    for service, channel_id in due["channels"].items():
        if service not in allowed:
            continue
        res = {"service": service, "channel_id": channel_id, "status": "sent", "error": "", "post_id": ""}
        try:
            out = http("https://api.buffer.com", {"query": buffer_mutation(clip, service, channel_id)},
                       headers={"Authorization": f"Bearer {BUFFER_KEY}"})
            if out.get("errors"):
                raise RuntimeError(out["errors"][0].get("message", "Buffer error"))
            made = out["data"]["createPost"]
            if made.get("post"):
                res["post_id"] = made["post"]["id"]
            else:
                res.update(status="failed", error=made.get("message", "unknown error"))
        except Exception as e:  # record the failure and carry on with the other channels
            res.update(status="failed", error=str(e)[:300])
        results.append(res)
        print(f"post: clip {clip['id']} -> {service}: {res['status']} {res['error']}")
    api("record_post", {"clip_id": clip["id"], "slot": due["slot"], "day": due["day"], "results": results})


# ---------- making clips ----------

def upload(path: Path):
    target = api("upload_url", {"name": path.name})
    ctype = "video/mp4" if path.suffix == ".mp4" else "image/jpeg"
    http(target["uploadUrl"], path.read_bytes(), headers={"content-type": ctype, "x-upsert": "true"},
         method="PUT", timeout=600)


def process(job: dict, engine) -> None:
    sid = job["source_id"]
    path, title = engine.download(job["url"], sid)
    words, picks = job.get("words"), None
    if job["stage"] == "transcribe":
        words = engine.caption_words(path) or engine.transcribe(path)
        if not words:
            raise RuntimeError("no speech found in this video")
        if not engine.config.ANTHROPIC_API_KEY:
            api("save_transcript", {"source_id": sid, "words": words, "title": title})
            print(f"source {sid}: transcribed, waiting for picks through the connector")
            return
        picks = engine.pick_moments(engine.sentences(words), job.get("brief", ""), engine.config.CLIPS_PER_SOURCE)
    else:
        picks = engine.validate_picks(job.get("picks") or [], engine.sentences(words))
    if not picks:
        raise RuntimeError("no usable moments were picked (check clip lengths of 20 to 59 seconds)")
    for n, clip in enumerate(picks):
        name = f"clip_{sid}_{n}_{int(time.time())}"
        out, cover = engine.config.WORK_DIR / f"{name}.mp4", engine.config.WORK_DIR / f"{name}.jpg"
        engine.render(path, clip, words, out, cover)
        upload(out)
        upload(cover)
        made = api("add_clip", {"source_id": sid, "start": clip["start"], "end": clip["end"], "hook": clip["hook"],
                                "caption": clip["caption"], "reason": clip["reason"], "score": clip["score"],
                                "file": out.name, "cover": cover.name})
        print(f"source {sid}: clip {made['id']} ({made['status']}) {clip['hook']!r}")
        out.unlink(missing_ok=True)
    api("source_done", {"source_id": sid, "title": title})


def make_clips():
    import engine
    for _ in range(MAX_JOBS):
        job = api("next_job").get("job")
        if not job:
            break
        try:
            process(job, engine)
        except Exception as e:
            traceback.print_exc()
            api("source_failed", {"source_id": job["source_id"], "error": str(e)})
    print("purge:", api("purge"))


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "peek"
    if not configured():
        # Not set up yet: finish quietly so the hourly run does not report a failure.
        print("no GitHub identity token and no CLIPFLOW_SECRET; nothing to do")
        out = os.environ.get("GITHUB_OUTPUT")
        if out and cmd == "peek":
            with open(out, "a") as f:
                f.write("jobs=false\npost=false\n")
        return
    if cmd == "peek":
        state = api("peek")
        print("peek:", state)
        out = os.environ.get("GITHUB_OUTPUT")
        if out:
            with open(out, "a") as f:
                f.write(f"jobs={'true' if state['jobs'] else 'false'}\npost={'true' if state['post_due'] else 'false'}\n")
    elif cmd == "post":
        post_due()
    elif cmd == "clips":
        make_clips()
    else:
        sys.exit(f"unknown command {cmd}")


if __name__ == "__main__":
    main()
