import unittest
from main import app, health, home

class AppTest(unittest.TestCase):
    def test_routes(self):
        self.assertTrue(home()["ok"])
        self.assertEqual(home()["service"], "python-fastapi")
        self.assertEqual(health(), {"ok": True})
        self.assertIn("/health", [route.path for route in app.routes])

    def test_no_control_plane_secrets(self):
        import os
        self.assertNotIn("CLOUDRU_KEY_SECRET", os.environ)
        self.assertNotIn("GIGACHAT_CREDENTIALS", os.environ)
