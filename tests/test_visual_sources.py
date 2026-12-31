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

    def test_wow_signal_rejects_railway_signal_and_accepts_radio_context(self):
        railway = app._photo("pixabay", "rail", "https://example.test/rail.jpg", 1200, 1600,
                             "signal system, railroad, transport, railway signal", "Author")
        telescope = app._photo("commons", "ear", "https://example.test/ear.jpg", 1200, 1600,
                               "Big Ear radio telescope observatory", "Author")
        printout = app._photo("commons", "print", "https://example.test/print.jpg", 1200, 1600,
                              "Wow signal computer printout 6EQUJ5", "Author")
        self.assertFalse(app._photo_matches(railway, "Wow signal", "Wow signal"))
        self.assertFalse(app._photo_matches(railway, "railway signal", "Wow signal"))
        self.assertTrue(app._photo_matches(telescope, "radio telescope", "Wow signal"))
        self.assertTrue(app._photo_matches(printout, "Wow signal", "Wow signal"))

    def test_wow_signal_russian_subject_rejects_fennec_and_uses_card(self):
        fennec = app._photo(
            "pixabay", "10215590", "https://example.test/fennec.jpg", 1200, 1600,
            "fennec, fox, desert, sand, sunset", "Author / Pixabay",
        )
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(app, "_photo_sources", return_value=[("Pixabay", lambda *a, **k: [fennec])]), \
             patch.object(app, "with_retry", side_effect=lambda label, fn, attempts=5: fn()), \
             patch.object(app, "_download_photo") as download:
            result = app.topic_photo(
                ["desert"], Path(directory) / "fennec.img", set(), [], "Сигнал Вау")
        self.assertFalse(result)
        download.assert_not_called()

        req = app.BuildRequest(scenes=[app.Scene(
            text="Радиотелескоп Big Ear сканировал сектор неба.",
            search_query="desert",
        )])
        with tempfile.TemporaryDirectory() as directory, \
             patch("builder.cover.make_card") as make_card:
            plan = app.plan_scene_media(req, [None], Path(directory), "wow-fennec")
        self.assertEqual(plan[0][0], "card")
        make_card.assert_called_once()

        telescope = app._photo(
            "pixabay", "6930896", "https://example.test/telescope.jpg", 1200, 1600,
            "Effelsberg radio telescope observatory", "Author / Pixabay",
        )
        self.assertTrue(app._photo_matches(telescope, "desert", "Сигнал Вау"))

    def test_wow_signal_rejects_one_world_observation_deck(self):
        hit = app._photo(
            "pixabay", "3481654", "https://example.test/manhattan.jpg", 1200, 1600,
            "manhattan, one world, building, One World Observatory, skyscraper",
            "Author / Pixabay",
        )
        self.assertFalse(app._photo_matches(hit, "observatory", "Сигнал Вау"))
        self.assertFalse(app._photo_matches(hit, "radio telescope", "Сигнал Вау"))

    def test_short_scene_word_wow_is_not_discarded(self):
        hit = app._photo("commons", "wow", "https://example.test/wow.jpg", 1200, 1600,
                         "Wow signal printout", "Author")
        self.assertTrue(app._photo_matches(hit, "Wow signal"))

    def test_ambiguous_word_alone_does_not_authorise_an_image(self):
        hit = app._photo("pixabay", "generic", "https://example.test/signal.jpg", 1200, 1600,
                         "electronic signal generator", "Author")
        self.assertFalse(app._photo_matches(hit, "signal"))

    def test_article_images_keep_the_wow_subject_filter(self):
        def page(pid, title, description):
            return {"pageid": pid, "title": title, "imageinfo": [{
                "mime": "image/jpeg", "width": 1200, "height": 900,
                "url": f"https://example.test/{pid}.jpg",
                "extmetadata": {"LicenseShortName": {"value": "Public domain"},
                                "ImageDescription": {"value": description}},
            }]}
        wrong = page(1, "File:Railway signal.jpg", "Railroad signal system and train")
        right = page(2, "File:Big Ear.jpg", "Big Ear radio telescope observatory")
        with tempfile.TemporaryDirectory() as directory, \
             patch.dict(app._ART_CACHE, {"wow signal": [wrong]}, clear=True), \
             patch.object(app, "with_retry", return_value=None):
            self.assertFalse(app.archive_image(
                "@article:Wow signal", Path(directory) / "wrong.img", set(), []))
        with tempfile.TemporaryDirectory() as directory, \
             patch.dict(app._ART_CACHE, {"wow signal": [right]}, clear=True), \
             patch.object(app, "with_retry", return_value=None):
            self.assertTrue(app.archive_image(
                "@article:Wow signal", Path(directory) / "right.img", set(), []))

    def test_missing_scene_image_becomes_card_instead_of_reusing_other_scene(self):
        req = app.BuildRequest(scenes=[
            app.Scene(text="Первая сцена", search_query="radio telescope"),
            app.Scene(text="Вторая сцена", search_query="computer printout"),
        ])
        own = [Path("/tmp/only-first-scene.jpg"), None]
        with tempfile.TemporaryDirectory() as directory, \
             patch("builder.cover.make_card") as make_card:
            plan = app.plan_scene_media(req, own, Path(directory), "test")
        self.assertEqual([row[0] for row in plan], ["own", "card"])
        self.assertIs(plan[0][1], own[0])
        self.assertNotEqual(plan[1][1], own[0])
        make_card.assert_called_once()

    def test_keyless_sources_are_available_without_new_secrets(self):
        with patch.dict(app.os.environ, {}, clear=True):
            names = [name for name, _ in app._photo_sources()]
        self.assertEqual(names, ["Openverse", "WordPress Photos"])


if __name__ == "__main__":
    unittest.main()
