#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
git init -q
git config user.email "eval@example.test"
git config user.name "Eval Fixture"
git add -A
git commit -qm "Initial sample app"
cp "$SCRIPT_DIR/working/src/auth/service.py" src/auth/service.py
