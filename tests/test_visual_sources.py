import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from builder import app


class VisualSourceTests(unittest.TestCase):
    def test_provider_failure_switches_to_next_source_and_saves_credit(self):
        hit = app._photo("openverse", "42", "https://example.test/otter.jpg", 1200, 1600, "otter portrait", "Author / Openverse")
        def unavailable(*args, **kwargs):
            raise RuntimeError("HTTP 429")
        def download(photo, dest):
            dest.write_bytes(b"image")
        used, credits = set(), []
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(app, "_photo_sources", return_value=[("Openverse", unavailable), ("WordPress", lambda *a, **k: [hit])]), \
             patch.object(app, "with_retry", side_effect=lambda label, fn, attempts=5: fn()), \
             patch.object(app, "_download_photo", side_effect=download):
            result = app.topic_photo(["otter"], Path(directory) / "photo.img", used, credits, "otter")
        self.assertTrue(result)
        self.assertEqual(used, {"openverse_42"})
        self.assertEqual(credits, ["openverse: Author / Openverse"])

    def test_photo_with_wrong_main_subject_is_rejected(self):
        hit = app._photo("openverse", "cat", "https://example.test/cat.jpg", 1200, 1600, "cat portrait", "Author")
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(app, "_photo_sources", return_value=[("Openverse", lambda *a, **k: [hit])]), \
             patch.object(app, "with_retry", side_effect=lambda label, fn, attempts=5: fn()), \
             patch.object(app, "_download_photo") as download:
            result = app.topic_photo(["animal"], Path(directory) / "photo.img", set(), [], "otter")
        self.assertFalse(result)
        download.assert_not_called()

    def test_keyless_sources_are_available_without_new_secrets(self):
        with patch.dict(app.os.environ, {}, clear=True):
            names = [name for name, _ in app._photo_sources()]
        self.assertEqual(names, ["Openverse", "WordPress Photos"])


if __name__ == "__main__":
    unittest.main()
