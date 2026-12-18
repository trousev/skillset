import unittest

from src.utils import fooHelper


class TestUtils(unittest.TestCase):
    def test_foo_helper_doubles(self):
        self.assertEqual(fooHelper(4), 8)
        self.assertEqual(fooHelper(0), 0)


if __name__ == "__main__":
    unittest.main()
