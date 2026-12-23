import base64
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

from builder import app


class FakeResponse:
    def __init__(self, status_code=200, payload=None, text=""):
        self.status_code = status_code
        self._payload = payload
        self.text = text

    def json(self):
        return self._payload


def gemini_payload(raw=b"RIFF\x00\x00\x00\x00WAVEfmt "):
    return {
        "steps": [{
            "type": "model_output",
            "content": [
                {"type": "text", "text": "промежуточный текст"},
                {"type": "audio", "data": base64.b64encode(raw).decode("ascii")},
            ],
        }],
    }


class GeminiTtsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.out = Path(self.temp.name) / "voice.mp3"

    def tearDown(self):
        self.temp.cleanup()

    def test_interactions_request_and_wav_audio_extraction(self):
        response = FakeResponse(payload=gemini_payload())
        with patch.object(app, "GEMINI_KEY", "secret"), \
             patch.object(app, "GEMINI_TTS_MODEL", "gemini-3.8-flash-tts"), \
             patch.object(app.httpx, "post", return_value=response) as post, \
             patch.object(app, "_pcm_to_mp3") as convert:
            app.gemini_synth("Тестовая фраза", self.out, attempts=1)

        url = post.call_args.args[0]
        body = post.call_args.kwargs["json"]
        self.assertEqual(url, "https://generativelanguage.googleapis.com/v1beta/interactions")
        self.assertEqual(body["model"], "gemini-3.8-flash-tts")
        self.assertEqual(body["input"][0]["content"][0]["text"], "Тестовая фраза")
        self.assertEqual(body["response_format"], {"type": "audio"})
        self.assertEqual(body["generation_config"]["speech_config"], [{"voice": app.GEMINI_TTS_VOICE}])
        raw = base64.b64decode(gemini_payload()["steps"][0]["content"][1]["data"])
        convert.assert_called_once_with(raw, self.out)

    def test_http_200_without_audio_recovers_on_next_attempt(self):
        empty = FakeResponse(payload={
            "finishReason": "NO_AUDIO",
            "steps": [{"type": "model_output", "content": [{"type": "text", "text": "нет звука"}]}],
        })
        with patch.object(app, "GEMINI_KEY", "secret"), \
             patch.object(app.httpx, "post", side_effect=[empty, FakeResponse(payload=gemini_payload())]) as post, \
             patch.object(app, "_pcm_to_mp3"), \
             patch.object(app.time, "sleep") as sleep:
            app.gemini_synth("Тест", self.out, attempts=2)

        self.assertEqual(post.call_count, 2)
        sleep.assert_called_once()

    def test_empty_audio_error_contains_finish_reason(self):
        empty = FakeResponse(payload={"finishReason": "NO_AUDIO", "steps": []})
        with patch.object(app, "GEMINI_KEY", "secret"), \
             patch.object(app.httpx, "post", return_value=empty), \
             patch.object(app.time, "sleep") as sleep:
            with self.assertRaisesRegex(RuntimeError, "NO_AUDIO"):
                app.gemini_synth("Тест", self.out, attempts=1)
        sleep.assert_not_called()

    def test_network_failure_recovers_with_jittered_backoff(self):
        with patch.object(app, "GEMINI_KEY", "secret"), \
             patch.object(app.httpx, "post", side_effect=[
                 httpx.ConnectError("1006"), FakeResponse(payload=gemini_payload()),
             ]) as post, \
             patch.object(app, "_pcm_to_mp3"), \
             patch.object(app.random, "uniform", return_value=2.75) as jitter, \
             patch.object(app.time, "sleep") as sleep:
            app.gemini_synth("Тест", self.out, attempts=2)

        self.assertEqual(post.call_count, 2)
        jitter.assert_called_once_with(2.5, 5)
        sleep.assert_called_once_with(2.75)

    def test_permanent_http_error_is_not_retried(self):
        response = FakeResponse(status_code=400, text="invalid request")
        with patch.object(app, "GEMINI_KEY", "secret"), \
             patch.object(app.httpx, "post", return_value=response) as post, \
             patch.object(app.time, "sleep") as sleep:
            with self.assertRaisesRegex(RuntimeError, "HTTP 400"):
                app.gemini_synth("Тест", self.out, attempts=6)
        post.assert_called_once()
        sleep.assert_not_called()

    def test_zero_quota_has_explicit_error(self):
        response = FakeResponse(status_code=429, text="quota exceeded, limit: 0")
        with patch.object(app, "GEMINI_KEY", "secret"), \
             patch.object(app.httpx, "post", return_value=response) as post:
            with self.assertRaisesRegex(RuntimeError, "лимит.*нулю"):
                app.gemini_synth("Тест", self.out, attempts=6)
        post.assert_called_once()

    def test_wav_and_headerless_pcm_use_correct_ffmpeg_input(self):
        with patch.object(app, "run") as run:
            app._pcm_to_mp3(b"RIFF\x00\x00\x00\x00WAVE", self.out)
            wav_cmd = run.call_args.args[0]
            self.assertNotIn("s16le", wav_cmd)

            app._pcm_to_mp3(b"\x00\x00" * 100, self.out)
            pcm_cmd = run.call_args.args[0]
            self.assertIn("s16le", pcm_cmd)
            self.assertIn("24000", pcm_cmd)


class EdgeAndFallbackTests(unittest.TestCase):
    def test_edge_1006_recovers_on_next_attempt(self):
        class FakeCommunicate:
            calls = 0

            def __init__(self, *args, **kwargs):
                pass

            async def save(self, path):
                type(self).calls += 1
                if type(self).calls == 1:
                    raise RuntimeError("1006")
                Path(path).write_bytes(b"mp3")

        with tempfile.TemporaryDirectory() as directory, \
             patch.object(app.edge_tts, "Communicate", FakeCommunicate), \
             patch.object(app.random, "uniform", return_value=1.0), \
             patch.object(app.time, "sleep") as sleep:
            out = Path(directory) / "edge.mp3"
            app.edge_synth("Тест", out, attempts=2)

        self.assertEqual(FakeCommunicate.calls, 2)
        sleep.assert_called_once_with(1.0)

    def test_synth_all_falls_back_to_gemini_after_edge_failure(self):
        calls = []

        def fake_synth(eng, text, out, attempts, scene_i=0, scene_n=1):
            calls.append(eng)
            if eng == "edge":
                raise RuntimeError("1006")

        with tempfile.TemporaryDirectory() as directory, \
             patch.object(app, "ENGINES", ["edge", "gemini"]), \
             patch.object(app, "FALLBACK", True), \
             patch.object(app, "WORKERS", 1), \
             patch.object(app, "synth_one", side_effect=fake_synth):
            _, engine = app.synth_all(["Первая сцена", "Вторая сцена"], Path(directory))

        self.assertEqual(engine, "gemini")
        self.assertEqual(calls, ["edge", "gemini", "gemini"])


if __name__ == "__main__":
    unittest.main()
