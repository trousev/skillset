"""Application wiring for the sample service."""

from src.auth import handle_login
from src.signup import signup_handler
from src.utils import fooHelper, format_user


def describe_login(username, password):
    result = handle_login(username, password)
    if result["status"] != 200:
        return "login failed"
    user = {"name": username, "role": "user"}
    return f"welcome {format_user(user)}"


def demo():
    print(describe_login("alice", "secret123"))
    print(fooHelper(21))


if __name__ == "__main__":
    demo()
