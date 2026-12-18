# Sample App

A small Python service used by subagent evals.

## Layout

- `src/auth/routes.py` — auth entry points (`handle_login`, `handle_logout`, `handle_me`)
- `src/auth/service.py` — token creation and authentication lookup
- `src/signup.py` — signup handler and input validation
- `src/utils.py` — shared helpers
- `src/app.py` — application wiring
- `tests/` — unittest suite
