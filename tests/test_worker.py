"""Worker tests: captions parsing, sentence numbering parity with the connector, Buffer mutation text,
and a full render through a fake API."""
import json, os, subprocess, sys
from pathlib import Path
os.environ.update(CLIPFLOW_URL="http://fake", CLIPFLOW_SECRET="s", CLIPFLOW_WORK="/tmp/cfwork")
sys.path.insert(0, str(Path(__file__).parent.parent / "worker"))
import engine, run

# json3 captions (auto captions: no punctuation, a pause between thoughts)
ev = lambda t, ws: {"tStartMs": t, "segs": [{"utf8": (" " if i else "") + w, "tOffsetMs": i * 300} for i, w in enumerate(ws)]}
data = {"events": [ev(1000, "so the first thing is simple".split()), {"tStartMs": 2500, "segs": [{"utf8": "\n"}]},
                   ev(5000, "[Music]".split()), ev(6000, "then you call them back".split())]}
words = engine.parse_json3(data)
assert [w["w"] for w in words][:6] == ["so", "the", "first", "thing", "is", "simple."], words[:6]
assert all(w["e"] > w["s"] for w in words)
print("captions ok:", " ".join(w["w"] for w in words))

# sentence numbering must match the TypeScript connector
text = "One two three. Four five! Six seven eight nine? " + " ".join(f"w{i}" for i in range(45)) + " end."
ws = [{"w": w, "s": i * 0.5, "e": i * 0.5 + 0.4} for i, w in enumerate(text.split())]
py = [(s["i"], s["s"], s["e"], s["text"]) for s in engine.sentences(ws)]
js = subprocess.run(["node", "--experimental-strip-types", "--no-warnings", "-e",
    "import('./supabase/functions/clipflow/core.ts').then(m=>console.log(JSON.stringify(m.sentences(JSON.parse(process.argv[1])).map(s=>[s.i,s.s,s.e,s.text]))))",
    json.dumps(ws)], capture_output=True, text=True, cwd=Path(__file__).parent.parent)
assert [tuple(x) for x in json.loads(js.stdout)] == py, js.stderr
print("sentence parity ok:", len(py), "sentences")

# Buffer mutation
clip = {"id": 1, "hook": 'Say "no" first', "caption": "Line one\nline two", "hashtags": "money #biz", "video_url": "https://x/c.mp4", "platforms": "youtube"}
m = run.buffer_mutation(clip, "youtube", "abc123")
assert 'mode: shareNow' in m and 'type: short' in m and '\\"no\\"' in m and '#money #biz #shorts' in m and "\n" not in m.split("text:")[1].split("channelId")[0]
print("mutation ok:", m[:150], "...")

# full job through a fake API (render stage, picks from the connector)
calls, uploads = [], []
def fake_api(action, body=None):
    calls.append((action, body))
    return {"upload_url": {"uploadUrl": "http://up/x", "public_url": "http://pub/x"}, "add_clip": {"id": 5, "status": "review"}}.get(action, {"ok": True})
run.api = fake_api
run.http = lambda url, body=None, **k: uploads.append((url, len(body), k.get("method"))) or {}
t, w2 = 5.0, []
for w in ("Most owners lose money on this and never notice. I ran the numbers on forty shops last year. The average owner paid three times too much. "
          "Here is the fix that took ten minutes. You call and ask for the retention desk. Then you say one sentence and wait. That call saved four thousand dollars a year. Try it this week.").split():
    w2.append({"w": w, "s": round(t, 2), "e": round(t + 0.3, 2)}); t += 0.42
n_s = len(engine.sentences(w2))
run.process({"source_id": 9, "url": "file:///tmp/t/src.mp4", "stage": "render", "words": w2,
             "picks": [{"first": 0, "last": n_s - 1, "hook": "Small business owner? Read this", "caption": "The ten minute call.", "reason": "payoff", "score": 9},
                       {"first": 0, "last": 0, "hook": "too short", "caption": "x"}]}, engine)
acts = [a for a, _ in calls]
assert acts == ["upload_url", "upload_url", "add_clip", "source_done"], acts
assert uploads[0][1] > 100000 and uploads[0][2] == "PUT"
print("render job ok: uploaded", [u[1] for u in uploads], "bytes;", calls[2][1]["file"])

# transcribe stage with no AI key stores the transcript for the connector
calls.clear()
engine.caption_words = lambda p: w2
engine.config.ANTHROPIC_API_KEY = ""
run.process({"source_id": 10, "url": "file:///tmp/t/src.mp4", "stage": "transcribe", "brief": ""}, engine)
assert [a for a, _ in calls] == ["save_transcript"] and len(calls[0][1]["words"]) == len(w2)
print("ALL WORKER TESTS PASSED")
