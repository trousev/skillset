"""Auth route handlers wired to the auth service."""

from .service import authenticate, create_token, logout

SESSIONS = {}


def handle_login(username, password):
    if not username or not password:
        return {"status": 400, "error": "missing credentials"}
    user = {"name": username, "role": "user"}
    token = create_token(user)
    SESSIONS[token] = user
    return {"status": 200, "token": token}


def handle_logout(token):
    logout(token)
    SESSIONS.pop(token, None)
    return {"status": 204}


def handle_me(token):
    user = authenticate(token, SESSIONS)
    if user is None:
        return {"status": 401}
    return {"status": 200, "user": user}
