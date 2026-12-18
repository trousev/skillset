"""Signup handler and input validation."""


def validate_signup(email, password):
    if len(password) < 8:
        raise ValueError("password must be at least 8 characters")
    return True


def signup_handler(email, password):
    validate_signup(email, password)
    return {"status": 201, "email": email}
