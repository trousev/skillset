DEFAULT_RETENTION_SECONDS = 300

# Entries older than the retention window are considered stale.
def is_fresh(age_seconds: int, retention_seconds: int = DEFAULT_RETENTION_SECONDS) -> bool:
    return age_seconds < retention_seconds
