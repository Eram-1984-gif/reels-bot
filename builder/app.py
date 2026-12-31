"""Сервис сборки видео: озвучка (edge-tts) + сток Pixabay + FFmpeg + загрузка в Supabase.
Всё бесплатно. Вызывается из n8n по HTTP."""
import asyncio
import base64
import html
import json
import os
import random
import re
import shutil
import subprocess
import sys
import time
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import edge_tts
import httpx
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

PIXABAY_KEY = os.environ.get("PIXABAY_API_KEY", "")
SUPABASE_URL = os.environ.get("SUPABASE_URL", "").rstrip("/")
SUPABASE_KEY = os.environ.get("SUPABASE_SERVICE_KEY", "")
SUPABASE_BUCKET = os.environ.get("SUPABASE_BUCKET", "reels")
VOICE = os.environ.get("TTS_VOICE") or "ru-RU-SvetlanaNeural"
def _signed(value: str, unit: str, default: str) -> str:
    """edge-tts требует знак: +5% / -3% / +0Hz. Если знака нет или значение нулевое, чиним."""
    v = (value or "").strip().strip("\"'").replace(" ", "")
    m = re.fullmatch(r"([+-]?)(\d+)" + unit, v, flags=re.I)
    if not m:
        return default
    return f"{m.group(1) or '+'}{m.group(2)}{unit}"


RATE = _signed(os.environ.get("TTS_RATE", ""), "%", "+0%")
PITCH = _signed(os.environ.get("TTS_PITCH", ""), "Hz", "+0Hz")
EXPRESSIVE = (os.environ.get("TTS_EXPRESSIVE") or "true").strip().lower() in ("1", "true", "yes", "on")
PAUSE = float(os.environ.get("TTS_PAUSE") or 0.25)
FALLBACK = (os.environ.get("TTS_FALLBACK") or "false").strip().lower() in ("1", "true", "yes", "on")
COVER_FIRST_FRAME = (os.environ.get("COVER_FIRST_FRAME") or "true").strip().lower() not in ("0", "false", "no", "off")
SUBTITLES = (os.environ.get("SUBTITLES") or "false").strip().lower() in ("1", "true", "yes", "on")
_raw = (os.environ.get("TTS_ENGINE") or "auto").lower().replace(" ", "")
ENGINES = ["edge", "silero", "piper"] if _raw == "auto" else [
    e for e in _raw.split(",") if e in ("edge", "silero", "gemini", "piper")]
ENGINES = ENGINES or ["edge", "silero", "piper"]
SILERO_MODEL = os.environ.get("SILERO_MODEL") or "v5_ru"
SILERO_SPEAKER = os.environ.get("SILERO_SPEAKER") or "xenia"
PIPER_VOICE = os.environ.get("PIPER_VOICE") or "ru_RU-irina-medium"
PIPER_DIR = Path(os.environ.get("PIPER_DIR") or "/voices")
GEMINI_KEY = os.environ.get("GEMINI_API_KEY", "")
GEMINI_TTS_MODEL = os.environ.get("GEMINI_TTS_MODEL") or "gemini-3.8-flash-tts"
GEMINI_TTS_VOICE = os.environ.get("GEMINI_TTS_VOICE") or "Kore"
MUSIC_DIR = Path(os.environ.get("MUSIC_DIR", "/music"))
WORK = Path(os.environ.get("WORK_DIR", "/work"))
WORKERS = max(1, min(6, int(os.environ.get("BUILD_WORKERS") or 3)))
_SEL_LOCK = threading.Lock()
MEDIA_STRICT = (os.environ.get("MEDIA_STRICT") or "true").lower() != "false"
_STOP_WORDS = {"incident", "mystery", "case", "affair", "disappearance", "the", "and", "from", "with", "history", "event"}
_AMBIGUOUS_VISUAL_WORDS = {
    "animal", "animals", "nature", "signal", "system", "space", "scene",
    "photo", "image", "picture", "history", "mystery", "incident", "event",
}
# Для неоднозначных названий недостаточно совпадения одного общего слова.
# Таблица задаёт подтверждающий контекст и явно конфликтующие предметы.
_VISUAL_DISAMBIGUATION = (
    {
        "triggers": (
            ("wow", "signal"), ("сигнал", "вау"),
            ("big", "ear"), ("большое", "ухо"),
        ),
        "accept": (
            "wow", "сигнал вау", "big ear", "большое ухо",
            "jerry ehman", "джерри эман", "ehman", "radio telescope",
            "радиотелескоп", "radio astronomy", "радиоастрономия",
            "observatory", "обсерватория", "computer printout", "распечатка",
            "6equj5", "hydrogen line", "линия водорода", "1420 mhz", "seti",
        ),
        "reject": (
            "railway", "railroad", "train", "locomotive", "traffic light",
            "signal system", "audio", "wow flutter", "sound mixer", "concert",
            "fennec", "fox", "desert", "sand", "sunset", "animal",
            "one world", "world observatory", "world trade center",
            "manhattan", "skyscraper", "observation deck", "city skyline",
            "фенек", "лиса", "лисица", "пустыня", "песок", "животное",
        ),
    },
)
VIDEO_FILTER = "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,setsar=1"
app = FastAPI(title="reels-builder")


class Scene(BaseModel):
    text: str
    search_query: str
    search_query_alt: str = ""
    archive_query: str = ""
    card_text: str = ""


class BuildRequest(BaseModel):
    scenes: list[Scene]
    subject: str = ""
    state_update: dict | None = None
    cover: dict | None = None


class DeleteRequest(BaseModel):
    name: str


def run(cmd, cwd=None):
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"{cmd[0]} завершился с ошибкой: {r.stderr[-1500:]}")
    return r.stdout


def duration(path) -> float:
    out = run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
               "-of", "default=nw=1:nk=1", str(path)])
    return float(out.strip())


def _retry_pause(attempt: int, attempts: int, base: float = 2, cap: float = 25) -> None:
    if attempt >= attempts - 1:
        return
    ceiling = min(base * 2 ** attempt, cap)
    time.sleep(random.uniform(ceiling * 0.5, ceiling))


def edge_synth(text: str, out: Path, attempts: int, rate: str = None, pitch: str = None) -> None:
    last = None
    for attempt in range(attempts):
        try:
            async def _go():
                r, pt = rate or RATE, pitch or PITCH
                await edge_tts.Communicate(text, VOICE, rate=r, **({} if pt == "+0Hz" else {"pitch": pt})).save(str(out))
            asyncio.run(_go())
            if out.exists() and out.stat().st_size > 0:
                return
            raise RuntimeError("пустой аудиофайл")
        except Exception as e:
            last = e
            print(f"[builder] edge-tts попытка {attempt + 1}/{attempts}: {str(e)[:300]}", flush=True)
            _retry_pause(attempt, attempts, base=2, cap=25)
    raise RuntimeError(f"не ответил после {attempts} попыток: {last}")


def _num(v: str) -> int:
    return int(re.sub(r"[^0-9+-]", "", v) or 0)


def _fmt(n: int, unit: str) -> str:
    n = max(-30 if unit == "%" else -20, min(30 if unit == "%" else 20, n))
    return f"{'+' if n >= 0 else '-'}{abs(n)}{unit}"


def expressive_params(sentence: str, idx: int, total: int, scene_i: int, scene_n: int):
    rate, pitch = _num(RATE), _num(PITCH)
    if scene_i == 0:
        rate += 5; pitch += 2
    elif scene_i == scene_n - 1:
        rate -= 3; pitch -= 1
    if sentence.rstrip().endswith("?"):
        pitch += 5
    elif sentence.rstrip().endswith("!"):
        pitch += 3; rate += 4
    if total > 1:
        if idx == 0:
            pitch += 1
        elif idx == total - 1:
            pitch -= 2
    return _fmt(rate, "%"), _fmt(pitch, "Hz")


def edge_expressive(text: str, out: Path, attempts: int, scene_i: int, scene_n: int) -> None:
    sents = [x.strip() for x in re.split(r"(?<=[.!?])\s+", text) if x.strip()] or [text]
    if len(sents) == 1 and not scene_i and not EXPRESSIVE:
        return edge_synth(text, out, attempts)
    parts = []
    try:
        for k, sent in enumerate(sents):
            part = out.with_name(f"{out.stem}_p{k}.mp3")
            r, pt = expressive_params(sent, k, len(sents), scene_i, scene_n)
            edge_synth(sent, part, attempts, rate=r, pitch=pt)
            parts.append(part)
        cmd = ["ffmpeg", "-y"]
        for pth in parts:
            cmd += ["-i", str(pth)]
        chain = "".join(f"[{i}:a]aresample=44100,aformat=channel_layouts=mono,apad=pad_dur={PAUSE if i < len(parts) - 1 else 0}[a{i}];" for i in range(len(parts)))
        chain += "".join(f"[a{i}]" for i in range(len(parts))) + "concat=n=" + str(len(parts)) + ":v=0:a=1[o]"
        run(cmd + ["-filter_complex", chain, "-map", "[o]", "-c:a", "libmp3lame", "-b:a", "128k", str(out)])
    finally:
        for pth in parts:
            pth.unlink(missing_ok=True)


def _pcm_to_mp3(raw: bytes, out: Path) -> None:
    src = out.with_suffix(".raw")
    src.write_bytes(raw)
    try:
        if raw[:4] == b"RIFF":
            cmd = ["ffmpeg", "-y", "-i", str(src)]
        else:
            cmd = ["ffmpeg", "-y", "-f", "s16le", "-ar", "24000", "-ac", "1", "-i", str(src)]
        run(cmd + ["-ar", "44100", "-ac", "2", "-c:a", "libmp3lame", "-b:a", "128k", str(out)])
    finally:
        src.unlink(missing_ok=True)


def _gemini_audio(payload: dict) -> bytes:
    blocks = []
    for step in payload.get("steps") or []:
        if step.get("type") != "model_output":
            continue
        for block in step.get("content") or []:
            if block.get("type") == "audio" and block.get("data"):
                blocks.append(block["data"])
    if not blocks:
        raise ValueError("аудиоблок не найден")
    raw = base64.b64decode(blocks[-1], validate=True)
    if not raw:
        raise ValueError("пустое аудио")
    return raw


def _gemini_diagnostic(payload) -> str:
    if not isinstance(payload, dict):
        return "ответ не является JSON-объектом"
    details = []
    containers = [payload] + list(payload.get("steps") or [])
    for container in containers:
        for key in ("finishReason", "finish_reason", "status", "error"):
            value = container.get(key)
            if value and f"{key}={value}" not in details:
                details.append(f"{key}={value}")
    step_types = [str(step.get("type", "?")) for step in payload.get("steps") or []]
    content_types = sorted({str(block.get("type", "?")) for step in payload.get("steps") or [] for block in step.get("content") or []})
    if step_types:
        details.append("steps=" + ",".join(step_types))
    if content_types:
        details.append("content=" + ",".join(content_types))
    return "; ".join(details) or "структура ответа неизвестна"


def gemini_synth(text: str, out: Path, attempts: int = 6) -> None:
    if not GEMINI_KEY:
        raise RuntimeError("не задан GEMINI_API_KEY")
    url = "https://generativelanguage.googleapis.com/v1beta/interactions"
    body = {"model": GEMINI_TTS_MODEL,
            "input": [{"type": "user_input", "content": [{"type": "text", "text": text}]}],
            "response_format": {"type": "audio"},
            "generation_config": {"speech_config": [{"voice": GEMINI_TTS_VOICE}]}}
    last = None
    for attempt in range(attempts):
        try:
            r = httpx.post(url, json=body, headers={"x-goog-api-key": GEMINI_KEY}, timeout=180)
        except Exception as e:
            last = f"сетевая ошибка: {e}"
            print(f"[builder] Gemini TTS попытка {attempt + 1}/{attempts}: {last}", flush=True)
            _retry_pause(attempt, attempts, base=5, cap=60)
            continue
        if r.status_code == 429 and "limit: 0" in r.text:
            raise RuntimeError("бесплатный лимит Gemini TTS для этого ключа равен нулю")
        if r.status_code in (429, 500, 502, 503, 504):
            last = f"HTTP {r.status_code}: {r.text[:300]}"
            print(f"[builder] Gemini TTS попытка {attempt + 1}/{attempts}: {last}", flush=True)
            _retry_pause(attempt, attempts, base=5, cap=60)
            continue
        if r.status_code >= 300:
            raise RuntimeError(f"Gemini TTS HTTP {r.status_code}: {r.text[:500]}")
        payload = None
        try:
            payload = r.json()
            raw = _gemini_audio(payload)
        except Exception as e:
            last = f"HTTP 200 без пригодного аудио: {e}; {_gemini_diagnostic(payload)}"
            print(f"[builder] Gemini TTS попытка {attempt + 1}/{attempts}: {last}", flush=True)
            _retry_pause(attempt, attempts, base=5, cap=60)
            continue
        _pcm_to_mp3(raw, out)
        return
    raise RuntimeError(f"Gemini TTS не ответил после {attempts} попыток: {last}")


_silero: dict = {}


def silero_synth(text: str, out: Path) -> None:
    import numpy as np
    import wave
    if "model" not in _silero:
        from silero import silero_tts
        _silero["model"] = silero_tts(language="ru", speaker=SILERO_MODEL)[0]
    audio = _silero["model"].apply_tts(text=text, speaker=SILERO_SPEAKER, sample_rate=48000)
    pcm = (audio.clamp(-1, 1).cpu().numpy() * 32767).astype(np.int16)
    wav = out.with_suffix(".wav")
    try:
        with wave.open(str(wav), "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(48000); w.writeframes(pcm.tobytes())
        run(["ffmpeg", "-y", "-i", str(wav), "-ar", "44100", "-ac", "2", "-c:a", "libmp3lame", "-b:a", "160k", str(out)])
    finally:
        wav.unlink(missing_ok=True)


def piper_synth(text: str, out: Path) -> None:
    model = PIPER_DIR / f"{PIPER_VOICE}.onnx"
    if not model.exists():
        run([sys.executable, "-m", "piper.download_voices", PIPER_VOICE, "--data-dir", str(PIPER_DIR)])
    wav = out.with_suffix(".wav")
    try:
        run([sys.executable, "-m", "piper", "-m", str(model), "--data-dir", str(PIPER_DIR), "-f", str(wav), "--", text])
        run(["ffmpeg", "-y", "-i", str(wav), "-ar", "44100", "-ac", "2", "-c:a", "libmp3lame", "-b:a", "128k", str(out)])
    finally:
        wav.unlink(missing_ok=True)


def clean_for_speech(text: str) -> str:
    t = text.replace(" ", " ").replace("‑", "-")
    t = re.sub(r"\s*[—–]\s*", ", ", t)
    t = re.sub(r"\s*[(\[]\s*", ", ", t)
    t = re.sub(r"\s*[)\]]\s*", ", ", t)
    t = re.sub(r"[«»\"“”„*_#]", "", t)
    t = re.sub(r"\s*\n+\s*", ". ", t)
    t = re.sub(r"(\.\s*){2,}|…", ". ", t)
    t = re.sub(r",\s*(,\s*)+", ", ", t)
    t = re.sub(r",\s*([.!?])", r"\1", t)
    t = re.sub(r"\s{2,}", " ", t).strip(" ,")
    if t and t[-1] not in ".!?":
        t += "."
    return t


def synth_one(eng: str, text: str, out: Path, attempts: int, scene_i: int = 0, scene_n: int = 1) -> None:
    if eng == "edge":
        if EXPRESSIVE:
            edge_expressive(text, out, attempts, scene_i, scene_n)
        else:
            edge_synth(text, out, attempts=attempts)
    elif eng == "silero":
        silero_synth(text, out)
    elif eng == "gemini":
        gemini_synth(text, out, attempts=attempts)
    else:
        piper_synth(text, out)


def synth_all(texts: list, wd: Path) -> tuple:
    engines = ENGINES if FALLBACK else ENGINES[:1]
    errors = []
    for k, eng in enumerate(engines):
        files = [wd / f"v{i}.mp3" for i in range(len(texts))]
        try:
            def one(i, eng=eng):
                synth_one(eng, clean_for_speech(texts[i]) or texts[i], files[i], attempts=6, scene_i=i, scene_n=len(texts))
            if eng == "edge" and WORKERS > 1 and len(texts) > 1:
                with ThreadPoolExecutor(max_workers=min(WORKERS, 2)) as ex:
                    for fut in [ex.submit(one, i) for i in range(len(texts))]:
                        fut.result()
            else:
                for i in range(len(texts)):
                    if i and eng == "gemini":
                        time.sleep(1.5)
                    one(i)
            print(f"[builder] озвучка: {eng}", flush=True)
            return files, eng
        except Exception as e:
            errors.append(f"{eng}: {e}")
            for f in files:
                f.unlink(missing_ok=True)
    raise RuntimeError("Озвучка не удалась (один голос на весь ролик). " + " | ".join(errors))


def tts(text: str, out: Path, state: dict) -> None:
    text = clean_for_speech(text) or text
    errors = []
    while state["i"] < len(ENGINES):
        eng = ENGINES[state["i"]]
        last = state["i"] == len(ENGINES) - 1
        try:
            if eng == "edge":
                edge_synth(text, out, attempts=6 if last else 2)
            elif eng == "silero":
                silero_synth(text, out)
            elif eng == "gemini":
                gemini_synth(text, out, attempts=6 if last else 2)
            else:
                piper_synth(text, out)
            return
        except Exception as e:
            errors.append(f"{eng}: {e}")
            state["i"] += 1
    raise RuntimeError("Озвучка не удалась. " + " | ".join(errors))


class NoRetry(RuntimeError):
    pass


def with_retry(label: str, fn, attempts: int = 5):
    last = None
    for i in range(attempts):
        try:
            return fn()
        except NoRetry as e:
            raise RuntimeError(f"{label}: {e}")
        except Exception as e:
            last = e
            code = getattr(getattr(e, "response", None), "status_code", None)
            if code and code < 500 and code != 429:
                break
            _retry_pause(i, attempts, base=2, cap=20)
    raise RuntimeError(f"{label}: {last}")


def _tag_hits(v: dict, words: list) -> int:
    tags = (v.get("tags") or "").lower()
    return sum(1 for w in words if (w[:5] if len(w) > 5 else w) in tags)


def stock_clip(query: str, alt: str, dest: Path, used: set, seconds: float = 6.0) -> None:
    if not PIXABAY_KEY:
        raise RuntimeError("Не задан PIXABAY_API_KEY")
    first_two = " ".join(query.split()[:2])
    attempts = [(query, True), (alt, True), (first_two, True), ("nature landscape", False)]
    seen = set()
    for q, strict in attempts:
        q = (q or "").strip()
        if not q or q in seen:
            continue
        seen.add(q)
        def _search(q=q):
            resp = httpx.get("https://pixabay.com/api/videos/", params={"key": PIXABAY_KEY, "q": q, "video_type": "film", "safesearch": "true", "per_page": 30}, timeout=30)
            resp.raise_for_status()
            return resp
        r = with_retry("Pixabay: поиск видео", _search)
        words = re.findall(r"[a-z]{3,}", q.lower())
        with _SEL_LOCK:
            hits = [v for v in r.json().get("hits", []) if v["id"] not in used and v.get("duration", 0) >= 3]
        if strict and words:
            hits = [v for v in hits if _tag_hits(v, words) >= 1]
        if not hits:
            continue
        def score(v):
            f = v.get("videos", {})
            big = f.get("large") or f.get("medium") or {}
            sc = 3 * _tag_hits(v, words)
            if big.get("height", 0) > big.get("width", 1):
                sc += 2
            if v.get("duration", 0) >= seconds:
                sc += 1
            return sc + random.random()
        with _SEL_LOCK:
            fresh = [x for x in sorted(hits, key=score, reverse=True)[:3] if x["id"] not in used] or [x for x in sorted(hits, key=score, reverse=True) if x["id"] not in used]
            if not fresh:
                continue
            v = random.choice(fresh)
            used.add(v["id"])
        files = v.get("videos", {})
        f = next((files[k] for k in ("large", "medium", "small") if files.get(k) and files[k].get("url")), None)
        if not f:
            continue
        def _download(url=f["url"]):
            with httpx.stream("GET", url, timeout=180, follow_redirects=True) as resp:
                resp.raise_for_status()
                with open(dest, "wb") as fh:
                    for chunk in resp.iter_bytes():
                        fh.write(chunk)
        with_retry("Pixabay: скачивание клипа", _download)
        return
    raise RuntimeError(f"Pixabay: не найдено подходящее видео по запросу «{query}»")


COMMONS_API = "https://commons.wikimedia.org/w/api.php"
WIKI_UA = {"User-Agent": "ReelsBot/1.0 (personal educational project)"}
ARCHIVE_ENABLED = (os.environ.get("ARCHIVE_IMAGES") or "true").lower() != "false"
ARCHIVE_ATTRIBUTION = (os.environ.get("ARCHIVE_ATTRIBUTION") or "true").lower() != "false"
_ART_LOCK = threading.Lock()
_ART_CACHE: dict = {}


def _normalise_visual_text(value) -> str:
    text = html.unescape(re.sub(r"<[^>]+>", " ", str(value or ""))).lower()
    return re.sub(r"\s+", " ", re.sub(r"[-_/–—]+", " ", text)).strip()


def _visual_words(source) -> list:
    return [w for w in re.findall(r"[a-zа-я0-9]{3,}", _normalise_visual_text(source))
            if w not in _STOP_WORDS]


def _visual_word_hit(hay: str, word: str) -> bool:
    # Короткие значимые слова (Wow) сохраняем; длинные сравниваем по устойчивому началу.
    prefix = word[:8] if len(word) > 8 else word
    return bool(re.search(r"\b" + re.escape(prefix), hay))


def _visual_rule_applies(rule, source) -> bool:
    return any(
        all(_visual_word_hit(source, word) for word in trigger)
        for trigger in rule["triggers"]
    )


def _visual_text_matches(hay, source) -> bool:
    hay = _normalise_visual_text(hay)
    source = _normalise_visual_text(source)
    if not hay or not source:
        return False
    for rule in _VISUAL_DISAMBIGUATION:
        if _visual_rule_applies(rule, source):
            if any(_normalise_visual_text(term) in hay for term in rule["reject"]):
                return False
            return any(_normalise_visual_text(term) in hay for term in rule["accept"])
    specific = [w for w in _visual_words(source) if w not in _AMBIGUOUS_VISUAL_WORDS]
    if not specific:
        return False
    # Для конкретной сцены нужны все её содержательные слова, а не любое одно.
    return all(_visual_word_hit(hay, word) for word in specific)


def archive_image(query: str, dest: Path, used: set, credits: list | None = None, subject: str = "") -> bool:
    IIPROPS = {"prop": "imageinfo", "iiprop": "url|size|mime|extmetadata", "iiurlwidth": 1600,
               "iiextmetadatafilter": "LicenseShortName|Restrictions|NonFree|Artist|ImageDescription|ObjectName|Categories"}
    article = query.startswith("@article:")
    def _search():
        resp = httpx.get(COMMONS_API, params={"action": "query", "format": "json", "generator": "search", "gsrsearch": f"{query} filetype:bitmap", "gsrnamespace": 6, "gsrlimit": 30, **IIPROPS}, headers=WIKI_UA, timeout=30)
        resp.raise_for_status()
        return resp
    def _article_pages():
        key = query[9:].strip().lower()
        with _ART_LOCK:
            if key in _ART_CACHE:
                return _ART_CACHE[key]
            titles = []
            try:
                for host in ("en.wikipedia.org", "ru.wikipedia.org"):
                    h = httpx.get(f"https://{host}/w/api.php", params={"action": "query", "format": "json", "list": "search", "srsearch": query[9:].strip(), "srlimit": 1}, headers=WIKI_UA, timeout=30).json()
                    hit = ((h.get("query") or {}).get("search") or [{}])[0].get("title")
                    if not hit:
                        continue
                    im = httpx.get(f"https://{host}/w/api.php", params={"action": "query", "format": "json", "titles": hit, "prop": "images", "imlimit": 60}, headers=WIKI_UA, timeout=30).json()
                    for pg0 in ((im.get("query") or {}).get("pages") or {}).values():
                        for x in pg0.get("images") or []:
                            t = x.get("title", "")
                            if t.lower().endswith((".jpg", ".jpeg", ".png")) and not re.search(r"flag|icon|logo|symbol|map|coat|commons-|wiki", t, re.I):
                                titles.append(t)
                    if titles:
                        break
                pages0 = []
                if titles:
                    r0 = httpx.get(COMMONS_API, params={"action": "query", "format": "json", "titles": "|".join(titles[:40]), **IIPROPS}, headers=WIKI_UA, timeout=30)
                    r0.raise_for_status()
                    pages0 = list(((r0.json().get("query") or {}).get("pages") or {}).values())
            except Exception as e:
                print(f"[builder] статья Википедии «{query[9:]}»: {e}", flush=True)
                pages0 = []
            _ART_CACHE[key] = pages0
            return pages0
    match_source = " ".join(x for x in (subject, query[9:] if article else query) if x).strip()
    if article:
        pages = _article_pages()
    else:
        r = with_retry("Wikimedia: поиск изображения", _search)
        pages = list(((r.json().get("query") or {}).get("pages") or {}).values())
    for pg in sorted(pages, key=lambda x: x.get("index", 99)):
        ii = (pg.get("imageinfo") or [{}])[0]
        meta = ii.get("extmetadata") or {}
        lic = (meta.get("LicenseShortName", {}).get("value") or "").lower()
        free = lic.startswith(("public domain", "cc0", "pd"))
        credit = ""
        if not free and ARCHIVE_ATTRIBUTION and lic.startswith("cc by") and not any(x in lic for x in ("sa", "nc", "nd")):
            artist = re.sub(r"<[^>]+>", "", meta.get("Artist", {}).get("value") or "").strip()
            artist = re.sub(r"\s+", " ", artist)[:60]
            if artist:
                credit = f"{artist} ({(meta.get('LicenseShortName') or {}).get('value')}, Wikimedia Commons)"
                free = True
        if not free or (meta.get("NonFree", {}).get("value") or "").lower() in ("true", "1"):
            continue
        if (meta.get("Restrictions", {}).get("value") or "").strip():
            continue
        if ii.get("mime") not in ("image/jpeg", "image/png"):
            continue
        if min(ii.get("width", 0), ii.get("height", 0)) < 600:
            continue
        hay = " ".join([str(pg.get("title", "")), str((meta.get("ObjectName") or {}).get("value", "")), re.sub(r"<[^>]+>", " ", str((meta.get("ImageDescription") or {}).get("value", ""))), str((meta.get("Categories") or {}).get("value", ""))])
        # Даже картинки из выбранной статьи обязаны подтверждать объект сцены.
        if not _visual_text_matches(hay, match_source):
            continue
        url = ii.get("thumburl") or ii.get("url")
        if not url:
            continue
        with _SEL_LOCK:
            if pg.get("pageid") in used:
                continue
            used.add(pg.get("pageid"))
        def _download(url=url):
            with httpx.stream("GET", url, headers=WIKI_UA, timeout=120, follow_redirects=True) as resp:
                resp.raise_for_status()
                with open(dest, "wb") as fh:
                    for chunk in resp.iter_bytes():
                        fh.write(chunk)
        with_retry("Wikimedia: скачивание изображения", _download)
        if credit and credits is not None and credit not in credits:
            credits.append(credit)
        return True
    return False


def _photo(provider, pid, url, width, height, tags, credit, **extra):
    item = {"id": f"{provider}_{pid}", "provider": provider, "url": url, "width": width or 0, "height": height or 0,
            "tags": html.unescape(re.sub(r"<[^>]+>", " ", tags or "")), "credit": credit or provider}
    item.update(extra)
    return item


def _pixabay_photo_search(query, per_page=30, portrait=True):
    key = os.environ.get("PIXABAY_API_KEY") or os.environ.get("PIXABAY_KEY")
    if not key:
        return []
    r = httpx.get("https://pixabay.com/api/", params={"key": key, "q": query, "per_page": per_page, "image_type": "photo", "safesearch": "true", "orientation": "vertical" if portrait else "horizontal"}, timeout=30)
    r.raise_for_status()
    return [_photo("pixabay", h.get("id"), h.get("largeImageURL") or h.get("webformatURL"), h.get("imageWidth"), h.get("imageHeight"), h.get("tags"), f"{h.get('user', 'Pixabay')} / Pixabay: {h.get('pageURL', '')}") for h in r.json().get("hits", []) if h.get("largeImageURL") or h.get("webformatURL")]


def _pexels_photo_search(query, per_page=30, portrait=True):
    key = os.environ.get("PEXELS_KEY")
    if not key:
        return []
    r = httpx.get("https://api.pexels.com/v1/search", params={"query": query, "per_page": min(per_page, 80), "size": "medium", "orientation": "portrait" if portrait else "landscape"}, headers={"Authorization": key}, timeout=30)
    r.raise_for_status()
    out = []
    for h in r.json().get("photos", []):
        src = h.get("src") or {}
        url = src.get("large2x") or src.get("large") or src.get("original")
        if url:
            out.append(_photo("pexels", h.get("id"), url, h.get("width"), h.get("height"), h.get("alt"), f"{h.get('photographer', 'Автор')} / Pexels: {h.get('url', '')}"))
    return out


def _unsplash_photo_search(query, per_page=30, portrait=True):
    key = os.environ.get("UNSPLASH_ACCESS_KEY") or os.environ.get("UNSPLASH_KEY")
    if not key:
        return []
    r = httpx.get("https://api.unsplash.com/search/photos", params={"query": query, "per_page": min(per_page, 30), "content_filter": "high", "orientation": "portrait" if portrait else "landscape"}, headers={"Authorization": "Client-ID " + key}, timeout=30)
    r.raise_for_status()
    out = []
    for h in r.json().get("results", []):
        urls, links, user = h.get("urls") or {}, h.get("links") or {}, h.get("user") or {}
        url = urls.get("regular") or urls.get("full")
        if not url:
            continue
        tags = " ".join([h.get("alt_description") or "", h.get("description") or ""] + [t.get("name", "") for t in h.get("tags") or []])
        out.append(_photo("unsplash", h.get("id"), url, h.get("width"), h.get("height"), tags, f"{user.get('name', 'Автор')} / Unsplash: {links.get('html', '')}", download_location=links.get("download_location"), access_key=key))
    return out


def _openverse_photo_search(query, per_page=30, portrait=True):
    headers = {}
    token = os.environ.get("OPENVERSE_TOKEN")
    if token:
        headers["Authorization"] = "Bearer " + token
    r = httpx.get("https://api.openverse.org/v1/images/", params={"q": query, "page_size": min(per_page, 50), "mature": "false", "aspect_ratio": "tall" if portrait else "wide"}, headers=headers, timeout=30)
    r.raise_for_status()
    out = []
    for h in r.json().get("results", []):
        url = h.get("url") or h.get("thumbnail")
        if not url:
            continue
        tags = " ".join([h.get("title") or ""] + [t.get("name", "") for t in h.get("tags") or []])
        license_name = " ".join(str(x or "") for x in (h.get("license"), h.get("license_version"))).strip()
        credit = f"{h.get('title') or 'Изображение'} — {h.get('creator') or 'автор не указан'}, {license_name or 'лицензия на странице источника'}: {h.get('foreign_landing_url') or h.get('url')} {h.get('license_url') or ''}"
        out.append(_photo("openverse", h.get("id"), url, h.get("width"), h.get("height"), tags, credit))
    return out


def _wordpress_photo_search(query, per_page=30, portrait=True):
    r = httpx.get("https://wordpress.org/photos/wp-json/wp/v2/photos", params={"search": query, "per_page": min(per_page, 50), "_embed": "1"}, timeout=30)
    r.raise_for_status()
    data = r.json()
    out = []
    for h in data if isinstance(data, list) else []:
        embedded = h.get("_embedded") or {}
        media = (embedded.get("wp:featuredmedia") or [{}])[0]
        details = media.get("media_details") or {}
        sizes = details.get("sizes") or {}
        large = sizes.get("large") or sizes.get("full") or {}
        url = large.get("source_url") or media.get("source_url")
        if not url:
            continue
        plain = (h.get("content") or {}).get("rendered", "")
        terms = []
        for group in embedded.get("wp:term") or []:
            terms += [t.get("name", "") for t in group if t.get("taxonomy") == "photo_tag"]
        author = (embedded.get("author") or [{}])[0].get("name", "Автор")
        title = (h.get("title") or {}).get("rendered", "")
        out.append(_photo("wordpress", h.get("id"), url, large.get("width") or details.get("width"), large.get("height") or details.get("height"), " ".join([title, plain] + terms), f"{author} / WordPress Photo Directory: {h.get('link', '')}"))
    return out


def _photo_sources():
    sources = []
    if os.environ.get("PIXABAY_API_KEY") or os.environ.get("PIXABAY_KEY"):
        sources.append(("Pixabay Photos", _pixabay_photo_search))
    if os.environ.get("PEXELS_KEY"):
        sources.append(("Pexels", _pexels_photo_search))
    if os.environ.get("UNSPLASH_ACCESS_KEY") or os.environ.get("UNSPLASH_KEY"):
        sources.append(("Unsplash", _unsplash_photo_search))
    return sources + [("Openverse", _openverse_photo_search), ("WordPress Photos", _wordpress_photo_search)]


def _photo_matches(hit, query, subject=""):
    tags = hit.get("tags") or ""
    # Конкретный запрос сцены важнее глобального subject. Subject нужен только
    # как контекст неоднозначности либо как запасной вариант при пустом запросе.
    source = query or subject
    context = " ".join(x for x in (subject, source) if x)
    for rule in _VISUAL_DISAMBIGUATION:
        normalised = _normalise_visual_text(context)
        if _visual_rule_applies(rule, normalised):
            return _visual_text_matches(tags, context)
    return _visual_text_matches(tags, source)


def _download_photo(hit, dest):
    if hit.get("download_location"):
        try:
            httpx.get(hit["download_location"], headers={"Authorization": "Client-ID " + hit["access_key"]}, timeout=15)
        except Exception as e:
            print(f"[builder] Unsplash download tracking: {e}", flush=True)
    def _download():
        with httpx.stream("GET", hit["url"], headers=WIKI_UA, timeout=120, follow_redirects=True) as resp:
            resp.raise_for_status()
            with open(dest, "wb") as fh:
                for chunk in resp.iter_bytes():
                    fh.write(chunk)
        if dest.stat().st_size < 10000:
            raise RuntimeError("файл изображения слишком мал")
    with_retry(f"{hit['provider']}: скачивание фото", _download, attempts=2)


def topic_photo(queries, dest, used, credits, subject=""):
    seen = set()
    for provider, search in _photo_sources():
        candidates = []
        for query in queries:
            try:
                hits = with_retry(f"{provider}: поиск фото", lambda q=query, fn=search: fn(q, per_page=30, portrait=True), attempts=2)
            except Exception as e:
                print(f"[builder] {provider}: запрос «{query}» не удался: {e}", flush=True)
                continue
            for hit in hits:
                pid = hit.get("id")
                if not pid or pid in seen or pid in used or not hit.get("url"):
                    continue
                seen.add(pid)
                if not _photo_matches(hit, query, subject):
                    continue
                w, h = hit.get("width") or 0, hit.get("height") or 0
                if w and h and min(w, h) < 500:
                    continue
                candidates.append(hit)
        candidates.sort(key=lambda x: ((x.get("height") or 0) > (x.get("width") or 1), x.get("height") or 0), reverse=True)
        for hit in candidates[:6]:
            with _SEL_LOCK:
                if hit["id"] in used:
                    continue
                used.add(hit["id"])
            try:
                _download_photo(hit, dest)
            except Exception as e:
                dest.unlink(missing_ok=True)
                print(f"[builder] {provider}: фото не скачано: {e}", flush=True)
                continue
            credit = f"{hit['provider']}: {hit['credit']}"
            if credit not in credits:
                credits.append(credit)
            print(f"[builder] {provider}: подходящее фото {hit['id']}", flush=True)
            return True
    return False


def image_to_clip(img: Path, seconds: float, dest: Path, variant: int = 0) -> None:
    frames = int(seconds * 30) + 30
    cy = "y='ih/2-(ih/zoom/2)'"
    if variant % 4 == 1:
        zp = f"z='if(eq(on,0),1.12,max(zoom-0.0006,1.0))':x='iw/2-(iw/zoom/2)':{cy}"
    elif variant % 4 == 2:
        zp = f"z='1.1':x='(iw-iw/zoom)*on/{frames}':{cy}"
    elif variant % 4 == 3:
        zp = f"z='1.1':x='(iw-iw/zoom)*(1-on/{frames})':{cy}"
    else:
        zp = f"z='min(zoom+0.0006,1.12)':x='iw/2-(iw/zoom/2)':{cy}"
    fc = "[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=40:8,eq=brightness=-0.08[bg];[0:v]scale=1080:1920:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,scale=2160:3840," + f"zoompan={zp}:d={frames}:s=1080x1920:fps=30,format=yuv420p[v]"
    run(["ffmpeg", "-y", "-loop", "1", "-i", str(img), "-filter_complex", fc, "-map", "[v]", "-frames:v", str(frames), "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", str(dest)])


def ass_time(t: float) -> str:
    h = int(t // 3600); m = int(t % 3600 // 60); s = t % 60
    return f"{h}:{m:02d}:{s:05.2f}"


def make_chunks(text: str, start: float, dur: float, n: int = 4):
    words = re.sub(r"[{}\\]", "", text).split()
    groups = [words[i:i + n] for i in range(0, len(words), n)]
    total = sum(len(" ".join(g)) for g in groups) or 1
    t = start; out = []
    for g in groups:
        s = " ".join(g); d = dur * len(s) / total
        out.append((t, t + d, s)); t += d
    return out


ASS_HEADER = """[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,DejaVu Sans,66,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,5,2,2,80,80,480,1

[Events]
Format: Layer, Start, End, Style, Name, Effect, Text
"""


def write_ass(events, path: Path) -> None:
    lines = [ASS_HEADER]
    for s, e, text in events:
        lines.append(f"Dialogue: 0,{ass_time(s)},{ass_time(e)},Default,,0,0,0,,{text}\n")
    path.write_text("".join(lines), encoding="utf-8")


def pick_music():
    tracks = sorted(MUSIC_DIR.glob("*.mp3")) if MUSIC_DIR.exists() else []
    return random.choice(tracks) if tracks else None


def supabase_base() -> str:
    raw = (os.environ.get("SUPABASE_URL") or "").strip().strip("\"'")
    if not raw or "ВАШ-ПРОЕКТ" in raw:
        raise RuntimeError("SUPABASE_URL не заполнен: нужен адрес проекта вида https://xxxx.supabase.co")
    m = re.search(r"https?://([a-z0-9]+)\.supabase\.co", raw, re.I)
    if m:
        return f"https://{m.group(1).lower()}.supabase.co"
    m = re.search(r"/project/([a-z0-9]+)", raw, re.I)
    if "supabase.com" in raw.lower() and m:
        return f"https://{m.group(1).lower()}.supabase.co"
    raise RuntimeError(f"SUPABASE_URL указан неверно: «{raw[:70]}». Нужен адрес проекта вида https://{raw[:70]}. Нужен адрес проекта вида https://xxxx.supabase.co")


def supabase_headers(content_type=None) -> dict:
    key = (os.environ.get("SUPABASE_SERVICE_KEY") or "").strip().strip("\"'")
    if not key:
        raise RuntimeError("Не задан SUPABASE_SERVICE_KEY")
    h = {"apikey": key}
    if not key.startswith("sb_"):
        h["Authorization"] = f"Bearer {key}"
    if content_type:
        h["Content-Type"] = content_type; h["x-upsert"] = "true"
    return h


def upload(path: Path, name: str, content_type: str = "video/mp4") -> str:
    base = supabase_base(); url = f"{base}/storage/v1/object/{SUPABASE_BUCKET}/{name}"; data = path.read_bytes()
    def _post():
        r = httpx.post(url, content=data, headers=supabase_headers(content_type), timeout=300)
        if r.status_code < 300:
            return
        hint = ""
        if "FUNCTION_PAYLOAD_TOO_LARGE" in r.text:
            hint = " Похоже, SUPABASE_URL указывает не на проект Supabase."
        elif r.status_code == 413:
            hint = " Файл больше лимита Supabase (50 МБ на бесплатном тарифе)."
        elif r.status_code in (401, 403):
            hint = " Проверьте ключ SUPABASE_SERVICE_KEY."
        elif r.status_code == 404 or "Bucket not found" in r.text:
            hint = f" Похоже, SUPABASE_URL указывает не на проект Supabase."
        msg = f"Supabase {r.status_code}: {r.text[:300]}.{hint}"
        if r.status_code < 500 and r.status_code != 429:
            raise NoRetry(msg)
        raise RuntimeError(msg)
    with_retry("Загрузка в Supabase", _post)
    return f"{base}/storage/v1/object/public/{SUPABASE_BUCKET}/{name}"


MAX_VIDEO_MB = float(os.environ.get("MAX_VIDEO_MB") or 18)


def shrink_if_needed(path: Path, seconds: float) -> None:
    limit = MAX_VIDEO_MB * 1024 * 1024
    if path.stat().st_size <= limit:
        return
    kbps = max(400, int(limit * 8 / max(seconds, 1) / 1000 - 180))
    small = path.with_name("small_" + path.name)
    run(["ffmpeg", "-y", "-i", str(path), "-c:v", "libx264", "-preset", "veryfast", "-b:v", f"{kbps}k", "-maxrate", f"{kbps}k", "-bufsize", f"{2 * kbps}k", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", str(small)])
    small.replace(path)


STATE_FILE = WORK / "state.json"


def load_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_state(update: dict) -> None:
    st = load_state(); st.update(update); WORK.mkdir(parents=True, exist_ok=True)
    tmp = STATE_FILE.with_suffix(".tmp"); tmp.write_text(json.dumps(st, ensure_ascii=False), encoding="utf-8"); tmp.replace(STATE_FILE)


@app.get("/state")
def get_state():
    return load_state()


def cover_name(video_name: str) -> str:
    return video_name.rsplit(".", 1)[0] + "_cover.jpg"


def send_cover_to_telegram(url: str, cv: dict, credits_text: str = "") -> None:
    token = (os.environ.get("TELEGRAM_BOT_TOKEN") or "").strip().strip("\"'")
    chat = (os.environ.get("TELEGRAM_CHAT_ID") or "").strip().strip("\"'")
    if not token or not chat:
        print("[builder] обложка не отправлена в Telegram: пустые TELEGRAM_BOT_TOKEN или TELEGRAM_CHAT_ID", flush=True)
        return
    for i in range(3):
        try:
            r = httpx.post(f"https://api.telegram.org/bot{token}/sendPhoto", timeout=30, json={"chat_id": chat, "photo": url, "caption": ("Обложка для ролика: " + str(cv.get("title", ""))[:200] + ("\n\nДобавьте в подпись:\n" + credits_text if credits_text else ""))[:1000]})
            if r.status_code == 200:
                print("[builder] обложка отправлена в Telegram", flush=True)
                return
            print(f"[builder] Telegram не принял обложку: {r.status_code} {r.text[:200]}", flush=True)
        except Exception as e:
            print(f"[builder] Telegram: ошибка отправки обложки: {str(e)[:150]}", flush=True)
        time.sleep(2 * (i + 1))


def final_encode(wd: Path, out_name: str, seconds: float, music, cover_path) -> None:
    sub = "ass=subs.ass" if SUBTITLES else "null"
    cmd = ["ffmpeg", "-y", "-i", "concat.mp4"]; nxt = 1
    if music:
        cmd += ["-stream_loop", "-1", "-i", str(music)]; nxt += 1
    use_cover = bool(cover_path and COVER_FIRST_FRAME)
    if use_cover:
        cmd += ["-i", str(cover_path)]
    fc = f"[0:v]{sub}[v0];"
    if use_cover:
        fc += f"[v0][{nxt}:v]overlay=0:0:enable='lt(n,2)',format=yuv420p[v]"
    else:
        fc += "[v0]format=yuv420p[v]"
    if music:
        fc += ";[1:a]volume=0.12[m];[0:a][m]amix=inputs=2:duration=first:dropout_transition=0,volume=1.8[a]"
        maps = ["-map", "[v]", "-map", "[a]"]
    else:
        maps = ["-map", "[v]", "-map", "0:a"]
    cmd += ["-filter_complex", fc] + maps
    cmd += ["-t", f"{seconds:.2f}", "-r", "30", "-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-maxrate", "2800k", "-bufsize", "5600k", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", out_name]
    run(cmd, cwd=wd)


@app.get("/health")
def health():
    return {"ok": True}


def plan_scene_media(req: BuildRequest, own: list, wd: Path, job: str) -> list:
    """Не переносит изображение другой сцены: без совпадения безопасна карточка."""
    plan = []
    for i, sc in enumerate(req.scenes):
        if own[i]:
            plan.append(("own", own[i], 0))
            continue
        card = wd / f"card{i}.jpg"
        try:
            try:
                from .cover import make_card
            except ImportError:
                from cover import make_card
            make_card((sc.card_text or sc.text)[:90], card, seed=f"{job}{i}")
        except Exception as e:
            raise RuntimeError(f"Не удалось создать карточку для сцены {i + 1}: {e}")
        plan.append(("card", card, i % 4))
    return plan


@app.post("/build")
def build(req: BuildRequest):
    if not 3 <= len(req.scenes) <= 12:
        raise HTTPException(400, "Нужно от 3 до 12 сцен")
    job = uuid.uuid4().hex[:8]; wd = WORK / job; wd.mkdir(parents=True, exist_ok=True)
    try:
        supabase_base(); supabase_headers()
        used: set = set(); used_archive: set = set(); credits: list = []; state = {"i": 0}; events = []; cursor = 0.0; timings = {}; t_stage = [time.time()]
        def lap(name):
            now = time.time(); timings[name] = round(now - t_stage[0], 1); print(f"[builder] этап «{name}»: {timings[name]} с", flush=True); t_stage[0] = now
        voices, tts_engine = synth_all([sc.text for sc in req.scenes], wd); lap("озвучка")
        subject = (req.subject or "").strip(); n_scenes = len(req.scenes)
        def acquire(i):
            sc = req.scenes[i]; archive_qs, photo_qs = [], []
            # Пустой archive_query означает, что подходящего реального кадра нет.
            # Не подменяем его общей статьёй или глобальным объектом всего ролика.
            for q in (sc.archive_query.strip(),):
                if q and q not in archive_qs:
                    archive_qs.append(q)
            for q in (sc.archive_query.strip(), sc.search_query.strip(), sc.search_query_alt.strip()):
                if q and not q.startswith("@article:") and q not in photo_qs:
                    photo_qs.append(q)
            if ARCHIVE_ENABLED:
                for q in archive_qs:
                    try:
                        img = wd / f"i{i}.img"
                        if archive_image(q, img, used_archive, credits):
                            return img
                    except Exception as e:
                        print(f"[builder] сцена {i + 1}: изображение «{q}» не получено: {e}", flush=True)
            try:
                img = wd / f"photo{i}.img"
                if topic_photo(photo_qs, img, used_archive, credits, subject):
                    return img
            except Exception as e:
                print(f"[builder] сцена {i + 1}: все фотостоки недоступны: {e}", flush=True)
            return None
        if WORKERS > 1 and n_scenes > 1:
            with ThreadPoolExecutor(max_workers=WORKERS) as ex:
                own = [f.result() for f in [ex.submit(acquire, i) for i in range(n_scenes)]]
        else:
            own = [acquire(i) for i in range(n_scenes)]
        lap("поиск изображений")
        plan = plan_scene_media(req, own, wd, job)
        kinds = [k for k, _, _ in plan]
        media_note = f"Кадры, прошедшие фильтр сцены: {kinds.count('own')} из {n_scenes}, текстовых карточек: {kinds.count('card')}"
        print(f"[builder] {media_note}", flush=True)
        def make_scene(i):
            sc = req.scenes[i]; kind, src, variant = plan[i]; voice, clip, seg = voices[i], wd / f"c{i}.mp4", wd / f"s{i}.mp4"
            vd = duration(voice); seg_len = vd + 0.15
            if kind == "stock":
                stock_clip(sc.search_query, sc.search_query_alt, clip, used, seg_len)
            else:
                image_to_clip(src, seg_len, clip, variant)
            run(["ffmpeg", "-y", "-stream_loop", "-1", "-i", str(clip), "-i", str(voice), "-map", "0:v:0", "-map", "1:a:0", "-t", f"{seg_len:.2f}", "-vf", VIDEO_FILTER, "-af", "apad", "-c:v", "libx264", "-preset", "superfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "44100", "-ac", "2", str(seg)])
            clip.unlink(missing_ok=True)
            return vd, seg_len
        if WORKERS > 1 and n_scenes > 1:
            with ThreadPoolExecutor(max_workers=WORKERS) as ex:
                results = [f.result() for f in [ex.submit(make_scene, i) for i in range(n_scenes)]]
        else:
            results = [make_scene(i) for i in range(n_scenes)]
        for i, (vd, seg_len) in enumerate(results):
            if SUBTITLES:
                events += make_chunks(req.scenes[i].text, cursor, vd)
            cursor += seg_len
        lap("клипы сцен")
        if SUBTITLES:
            write_ass(events, wd / "subs.ass")
        (wd / "list.txt").write_text("".join(f"file 's{i}.mp4'\n" for i in range(len(scenes))), encoding="utf-8")
        run(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", "list.txt", "-c", "copy", "concat.mp4"], cwd=wd); lap("склейка")
        music = pick_music(); out_name = f"reel_{time.strftime('%Y%m%d_%H%M%S')}_{job}.mp4"; cpath = None
        if req.cover:
            try:
                from cover import make_cover
                cv = req.cover; print(f"[builder] обложка: {cv}", flush=True)
                cpath = make_cover(str(cv.get("label", "")), str(cv.get("title", "")), str(cv.get("sub", "")), wd / "cover.jpg", seed=out_name)
            except Exception as e:
                print(f"[builder] обложка не создана: {e}", flush=True)
        else:
            print("[builder] обложка не запрошена")
        try:
            final_encode(wd, out_name, cursor, music, cpath)
        except Exception as e:
            if not cpath:
                raise
            print(f"[builder] сборка с обложкой не удалась, собираю без неё: {str(e)[:200]}", flush=True)
            final_encode(wd, out_name, cursor, music, None)
        lap("финальная кодировка"); shrink_if_needed(wd / out_name, cursor)
        video_url = upload(wd / out_name, out_name); lap("загрузка видео")
        cover_url = ""; credits_text = ("Фото: " + "; ".join(credits))[:700] if credits else ""
        if cpath:
            try:
                cover_url = upload(cpath, cover_name(out_name), "image/jpeg")
                print(f"[builder] обложка создана и загружена: {cover_url}", flush=True)
                send_cover_to_telegram(cover_url, req.cover, credits_text)
            except Exception as e:
                print(f"[builder] обложка пропущена: {e}", flush=True)
        if req.state_update:
            try:
                save_state(req.state_update)
            except Exception as e:
                print(f"[builder] не удалось сохранить состояние: {e}", flush=True)
        print(f"[builder] всего: {round(sum(timings.values()), 1)} с, этапы: {timings}", flush=True)
        return {"video_url": video_url, "name": out_name, "duration": round(cursor, 1), "cover_url": cover_url, "credits_text": credits_text, "timings": timings, "media_note": media_note, "tts_engine": tts_engine}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, str(e))
    finally:
        shutil.rmtree(wd, ignore_errors=True)


@app.post("/delete")
def delete(req: DeleteRequest):
    try:
        url = f"{supabase_base()}/storage/v1/object/{SUPABASE_BUCKET}/{req.name}"
        r = httpx.delete(url, headers=supabase_headers(), timeout=60)
        try:
            httpx.delete(f"{supabase_base()}/storage/v1/object/{SUPABASE_BUCKET}/{cover_name(req.name)}", headers=supabase_headers(), timeout=60)
        except Exception:
            pass
        return {"status": r.status_code}
    except Exception as e:
        return {"status": 0, "error": str(e)}
