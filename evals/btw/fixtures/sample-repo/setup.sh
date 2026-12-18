#!/usr/bin/env bash
set -euo pipefail
git init -q
git config user.email "eval@example.test"
git config user.name "Eval Fixture"
git add -A
git commit -qm "Initial sample app"
