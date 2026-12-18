#!/usr/bin/env bash
set -euo pipefail
git init -q -b main
git config user.email "eval@example.test"
git config user.name "Eval Fixture"
git init -q --bare .git/remote.git
git remote add origin "$(pwd)/.git/remote.git"
git add -A
git commit -qm "Initial mini repo"
git push -q -u origin main

# Open PR #2 branch: an extra commit ahead of main.
git checkout -q -b feature/signup-edge-tests
cat > tests/test_signup_edge_cases.py <<'PY'
import unittest

from src.signup import validate_signup


class TestSignupEdgeCases(unittest.TestCase):
    def test_rejects_empty_password(self):
        with self.assertRaises(ValueError):
            validate_signup("user@example.com", "")

    def test_rejects_email_without_at_sign(self):
        with self.assertRaises(ValueError):
            validate_signup("example.com", "secret123")


if __name__ == "__main__":
    unittest.main()
PY
git add -A
git commit -qm "Add signup edge-case tests"
git push -q -u origin feature/signup-edge-tests
git checkout -q main
