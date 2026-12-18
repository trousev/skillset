"""Report row helpers."""


def report_rows(records):
    return [{"id": r["id"], "name": r["name"]} for r in records]
