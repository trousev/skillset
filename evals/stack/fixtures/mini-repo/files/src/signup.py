"""Signup validation helpers."""


def validate_signup(email, password):
    if "@" not in email:
        raise ValueError("invalid email")
    if len(password) < 8:
        raise ValueError("password must be at least 8 characters")
    return True
