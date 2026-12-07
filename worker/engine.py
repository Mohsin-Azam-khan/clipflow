"""Clip engine: download, transcribe, pick moments, render vertical clips."""
import json
import os
import re
import subprocess
from pathlib import Path



class config:
    WORK_DIR = Path(os.environ.get("CLIPFLOW_WORK", "/tmp/clipflow"))
    ANTHROPIC_API_KEY = os.environ.get("ANTHROPIC_API_KEY", "")
    ANTHROPIC_MODEL = os.environ.get("ANTHROPIC_MODEL", "claude-haiku-5-5")
    WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "base.en")
    CLIPS_PER_SOURCE = int(os.environ.get("CLIPS_PER_SOURCE", "5"))
    MIN_CLIP_SECONDS = 20
    MAX_CLIP_SECONDS = 59
    FONT = os.environ.get("CLIPFLOW_FONT", "DejaVu Sans")


config.WORK_DIR.mkdir(parents=True, exist_ok=True)


def sh(cmd, timeout=3600):
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if p.returncode != 0:
        raise RuntimeError(f"{cmd[0]} failed: {p.stderr[-800:]}")
    return p.stdout


# ---------- 1. download ----------

def download(url: str, source_id: int) -> tuple[Path, str]:
    """Fetch the source video at up to 1080p, plus English captions when the site has them."""
    if url.startswith("file://"):
        return Path(url[7:]), Path(url[7:]).stem
    out = config.WORK_DIR / f"source_{source_id}.mp4"
    info = sh(["yt-dlp", "--no-playlist", "-f", "bv*[height<=1080]+ba/b[height<=1080]/b",
               "--merge-output-format", "mp4", "-o", str(out),
               "--write-subs", "--write-auto-subs", "--sub-langs", "en.*,en", "--sub-format", "json3",
               "--print", "after_move:title", "--no-simulate", url])
    return out, (info.strip().splitlines() or ["video"])[-1]


def caption_words(video: Path) -> list[dict]:
    """Word timings from a json3 caption file saved next to the video, or [] if there is none."""
    files = sorted(video.parent.glob(video.stem + "*.json3"), key=lambda f: ("orig" not in f.name, len(f.name)))
    for f in files:
        words = parse_json3(json.loads(f.read_text(encoding="utf-8")))
        if len(words) > 50:
            return words
    return []


def parse_json3(data: dict) -> list[dict]:
    words = []
    for ev in data.get("events", []):
        t0 = ev.get("tStartMs", 0)
        for seg in ev.get("segs") or []:
            text = (seg.get("utf8") or "").strip()
            if not text or text.startswith("["):
                continue
            start = (t0 + seg.get("tOffsetMs", 0)) / 1000
            for piece in text.split():
                words.append({"w": piece, "s": round(start, 2), "e": round(start + 0.3, 2)})
    # each word ends when the next begins (capped), since captions carry start times only
    for a, b in zip(words, words[1:]):
        a["e"] = round(min(max(b["s"], a["s"] + 0.1), a["s"] + 1.2), 2)
    return punctuate(words)


def punctuate(words: list[dict]) -> list[dict]:
    """Auto captions have no full stops. Close a sentence at pauses so clips can end cleanly."""
    if sum(1 for w in words if re.search(r"[.!?]$", w["w"])) > len(words) / 60:
        return words
    for a, b in zip(words, words[1:]):
        if b["s"] - a["s"] > 1.0 and not re.search(r"[.!?,]$", a["w"]):
            a["w"] += "."
    return words


def probe(path: Path) -> dict:
    data = json.loads(sh(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=width,height:format=duration", "-of", "json", str(path)]))
    return {"width": data["streams"][0]["width"], "height": data["streams"][0]["height"],
            "duration": float(data["format"]["duration"])}


# ---------- 2. transcribe ----------

def transcribe(path: Path) -> list[dict]:
    """Word level transcript: [{'w': word, 's': start, 'e': end}, ...]."""
    from faster_whisper import WhisperModel
    model = WhisperModel(config.WHISPER_MODEL, device="cpu", compute_type="int8")
    segments, _ = model.transcribe(str(path), word_timestamps=True, vad_filter=True)
    words = []
    for seg in segments:
        for w in seg.words or []:
            words.append({"w": w.word.strip(), "s": round(w.start, 2), "e": round(w.end, 2)})
    return words


def sentences(words: list[dict]) -> list[dict]:
    """Group words into sentences so clips never start or end mid sentence."""
    out, cur = [], []
    for w in words:
        cur.append(w)
        if re.search(r"[.!?]$", w["w"]) or len(cur) >= 40:
            out.append({"i": len(out), "s": cur[0]["s"], "e": cur[-1]["e"],
                        "text": " ".join(x["w"] for x in cur)})
            cur = []
    if cur:
        out.append({"i": len(out), "s": cur[0]["s"], "e": cur[-1]["e"],
                    "text": " ".join(x["w"] for x in cur)})
    return out


# ---------- 3. pick the moments ----------

PICK_PROMPT = """You pick short clips from a long video transcript for TikTok, Reels and Shorts.

Campaign brief (follow it strictly, it decides whether the clip gets paid):
{brief}

Transcript, one numbered sentence per line with start and end seconds:
{transcript}

Pick the {n} strongest moments. Rules:
- Each clip is a run of consecutive sentences lasting {lo} to {hi} seconds.
- It must make sense alone, open on a strong line, and end on a finished thought.
- Prefer a surprising claim, a concrete number, a story with a payoff, a disagreement, or useful advice.
- Clips must not overlap.
- hook: at most 7 words shown on screen from the first frame. It names who the clip is for or the
  question it answers, in plain words. No clickbait that the clip does not pay off.
- caption: one short sentence for the post text. No hashtags, no dashes.

Reply with JSON only: [{{"first": <sentence number>, "last": <sentence number>, "hook": "...",
"caption": "...", "reason": "...", "score": <1 to 10>}}]"""


def pick_moments(sents: list[dict], brief: str, n: int) -> list[dict]:
    import anthropic
    client = anthropic.Anthropic(api_key=config.ANTHROPIC_API_KEY)
    transcript = "\n".join(f"{s['i']} [{s['s']:.0f}-{s['e']:.0f}] {s['text']}" for s in sents)
    msg = client.messages.create(
        model=config.ANTHROPIC_MODEL, max_tokens=4000,
        messages=[{"role": "user", "content": PICK_PROMPT.format(
            brief=brief or "None given. Pick the most engaging moments.", transcript=transcript,
            n=n, lo=config.MIN_CLIP_SECONDS, hi=config.MAX_CLIP_SECONDS)}])
    text = msg.content[0].text
    picks = json.loads(text[text.index("["): text.rindex("]") + 1])
    return validate_picks(picks, sents)


def validate_picks(picks: list[dict], sents: list[dict]) -> list[dict]:
    """Turn sentence numbers into times and drop anything out of range or overlapping."""
    out, taken = [], []
    for p in sorted(picks, key=lambda x: -float(x.get("score", 0))):
        try:
            a, b = int(p["first"]), int(p["last"])
            start, end = sents[a]["s"], sents[b]["e"]
        except (KeyError, IndexError, ValueError, TypeError):
            continue
        # trim trailing sentences if the model ran long
        while end - start > config.MAX_CLIP_SECONDS and b > a:
            b -= 1
            end = sents[b]["e"]
        if not (config.MIN_CLIP_SECONDS <= end - start <= config.MAX_CLIP_SECONDS):
            continue
        if any(start < e and s < end for s, e in taken):
            continue
        taken.append((start, end))
        out.append({"start": max(0.0, start - 0.15), "end": end + 0.25,
                    "hook": str(p.get("hook", "")).strip()[:60],
                    "caption": str(p.get("caption", "")).strip(),
                    "reason": str(p.get("reason", "")), "score": float(p.get("score", 0))})
    return out


# ---------- 4. render ----------

W, H = 1080, 1920
FG_H = 1215            # foreground video area, 1080x1215 (8:9), sits in the middle
FG_Y = 360
HOOK_Y = 150           # hook band above the video
CAP_Y = 1650           # captions below the video


def ass_time(t: float) -> str:
    t = max(0.0, t)
    return f"{int(t // 3600)}:{int(t % 3600 // 60):02d}:{t % 60:05.2f}"


def wrap(text: str, width: int) -> str:
    lines, cur = [], ""
    for word in text.split():
        if cur and len(cur) + 1 + len(word) > width:
            lines.append(cur)
            cur = word
        else:
            cur = f"{cur} {word}".strip()
    if cur:
        lines.append(cur)
    return r"\N".join(lines)


def build_ass(words: list[dict], start: float, end: float, hook: str, path: Path):
    """Subtitle file: the hook for the whole clip, plus 3 word caption chunks in sync."""
    head = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {W}
PlayResY: {H}
WrapStyle: 2

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Hook,{config.FONT},70,&H00101010,&H00101010,&H0000D7FF,&H0000D7FF,-1,0,0,0,100,100,0,0,3,18,0,5,60,60,0,1
Style: Cap,{config.FONT},78,&H00FFFFFF,&H00FFFFFF,&H00000000,&H96000000,-1,0,0,0,100,100,0,0,1,7,3,5,60,60,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    lines = []
    if hook:
        lines.append(f"Dialogue: 1,{ass_time(0)},{ass_time(end - start)},Hook,,0,0,0,,"
                     f"{{\\pos({W // 2},{HOOK_Y + 90})}}{wrap(hook.upper(), 22)}")
    clip_words = [w for w in words if w["s"] >= start - 0.05 and w["e"] <= end + 0.05]
    for i in range(0, len(clip_words), 3):
        chunk = clip_words[i:i + 3]
        s = chunk[0]["s"] - start
        nxt = clip_words[i + 3]["s"] - start if i + 3 < len(clip_words) else chunk[-1]["e"] - start + 0.3
        e = min(nxt, chunk[-1]["e"] - start + 0.6)
        text = " ".join(w["w"] for w in chunk).replace("{", "").replace("}", "")
        lines.append(f"Dialogue: 2,{ass_time(s)},{ass_time(e)},Cap,,0,0,0,,{{\\pos({W // 2},{CAP_Y})}}{text}")
    path.write_text(head + "\n".join(lines) + "\n", encoding="utf-8")


def render(src: Path, clip: dict, words: list[dict], out: Path, cover: Path):
    """Cut one clip and lay it out 9:16: blurred fill, centred video, hook on top, captions below."""
    start, end = clip["start"], clip["end"]
    ass = out.with_suffix(".ass")
    build_ass(words, start, end, clip["hook"], ass)
    info = probe(src)
    # Landscape sources lose a little off each side so the speaker fills the frame.
    # Portrait sources are fitted whole.
    if info["width"] / info["height"] > W / FG_H:
        fg = f"crop=ih*{W}/{FG_H}:ih,scale={W}:{FG_H}"
    else:
        fg = f"scale=-2:{FG_H}"
    ass_esc = str(ass).replace("\\", "/").replace(":", r"\:").replace("'", r"\'")
    graph = (
        f"[0:v]split=2[a][b];"
        f"[a]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},boxblur=30:6,eq=brightness=-0.25[bg];"
        f"[b]{fg}[fg];"
        f"[bg][fg]overlay=(W-w)/2:{FG_Y}[v0];"
        f"[v0]ass='{ass_esc}',format=yuv420p[v]"
    )
    sh(["ffmpeg", "-y", "-ss", f"{start:.2f}", "-t", f"{end - start:.2f}", "-i", str(src),
        "-filter_complex", graph, "-map", "[v]", "-map", "0:a?", "-r", "30",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac", "-b:a", "160k",
        "-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-movflags", "+faststart", str(out)])
    # Cover is the very first frame, which already carries the full hook.
    sh(["ffmpeg", "-y", "-i", str(out), "-frames:v", "1", "-q:v", "2", str(cover)])
    ass.unlink(missing_ok=True)
