"""Authentication service: token creation and lookup."""

import secrets

TOKEN_STORE = {}


def create_token(user):
    token = secrets.token_hex(8)
    TOKEN_STORE[token] = user
    return token


def authenticate(token, store=None):
    if not token:
        return None
    store = store if store is not None else TOKEN_STORE
    user = store.get(token)
    if user is None:
        return None
    return user


def logout(token, store=None):
    store = store if store is not None else TOKEN_STORE
    store.pop(token, None)
