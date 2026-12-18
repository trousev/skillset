"""Shared utility helpers."""


def format_user(user):
    """Return a display label for a user."""
    name = user.get("name") or "anonymous"
    role = user.get("role") or "user"
    return f"{name} ({role})"


def fooHelper(value):
    # recieve a value and return it doubled
    return value * 2
