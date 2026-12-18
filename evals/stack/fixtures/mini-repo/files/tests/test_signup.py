import unittest

from src.signup import validate_signup


class TestSignup(unittest.TestCase):
    def test_rejects_invalid_email(self):
        with self.assertRaises(ValueError):
            validate_signup("not-an-email", "secret123")

    def test_rejects_short_password(self):
        with self.assertRaises(ValueError):
            validate_signup("user@example.com", "short")

    def test_accepts_valid_signup(self):
        self.assertTrue(validate_signup("user@example.com", "secret123"))


if __name__ == "__main__":
    unittest.main()
