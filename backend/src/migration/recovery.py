"""Pure conversion-age policy. Age alone never authorizes an operation."""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone


ROLLBACK_WINDOW_DAYS = 14
_WINDOW = timedelta(days=ROLLBACK_WINDOW_DAYS)

# fromisoformat alone truncates sub-microsecond fractions and normalizes
# malformed offsets such as +01:60. Neither is safe at a strict cutoff.
_TIMESTAMP = re.compile(
    r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?"
    r"(?:Z|[+-]\d{2}:?[0-5]\d)?", re.ASCII
)


def utc(value, *, legacy_utc: bool = False) -> datetime | None:
    """Normalize an instant without assuming the host's time zone.

    Only a caller with independent proof of a legacy UTC source may opt in
    to interpreting an otherwise naive timestamp as UTC.
    """
    try:
        if isinstance(value, str):
            if not _TIMESTAMP.fullmatch(value) or value.endswith(("-00:00", "-0000")):
                return None
            value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if not isinstance(value, datetime):
            return None
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc) if legacy_utc is True else None
        if value.utcoffset() is None:
            return None
        normalized = value.astimezone(timezone.utc)
        # A named zone can assign an offset even to a skipped local time.
        return normalized if normalized.astimezone(value.tzinfo) == value else None
    except (ValueError, OverflowError, TypeError, NotImplementedError):
        return None


def age_permissions(start, end, now) -> dict:
    """Evaluate both proven bounds of the same conversion in elapsed UTC time.

    Rollback must be safe even at the earliest possible conversion instant;
    cleanup must be safe even at the latest. Neither cutoff is inclusive.
    """
    start, end, now = utc(start), utc(end), utc(now)

    def invalid(reason):
        return dict(rollback=False, cleanup=False, evaluated_at=now,
                    rollback_deadline=None, cleanup_deadline=None,
                    disposition="UNVERIFIABLE", reason=reason)

    if now is None:
        return invalid("invalid_now")
    if start is None:
        return invalid("invalid_start")
    if end is None:
        return invalid("invalid_end")
    if start > end:
        return invalid("reversed_bounds")
    if end > now:
        return invalid("future_conversion")
    try:
        rollback_deadline = start + _WINDOW
        cleanup_deadline = end + _WINDOW
    except OverflowError:
        return invalid("deadline_overflow")

    if now < rollback_deadline:
        disposition, reason = "ROLLBACK", "before_rollback_deadline"
    elif now > cleanup_deadline:
        disposition, reason = "CLEANUP", "after_cleanup_deadline"
    else:
        disposition = "HOLD"
        reason = "at_deadline" if now in (rollback_deadline, cleanup_deadline) else "uncertainty_gap"
    return dict(rollback=disposition == "ROLLBACK", cleanup=disposition == "CLEANUP",
                evaluated_at=now, rollback_deadline=rollback_deadline,
                cleanup_deadline=cleanup_deadline, disposition=disposition, reason=reason)


def point_age_status(instant, now, *, rollback: bool, days: int) -> dict:
    """Compatibility adapter for a single proven instant, not an uncertain interval."""
    key = "allowed" if rollback else "eligible"
    instant = utc(instant)
    age = age_permissions(instant, instant, now)
    valid_limit = type(days) is int and 0 <= days <= timedelta.max.days
    if not valid_limit or age["disposition"] == "UNVERIFIABLE":
        reason = age["reason"] if valid_limit else "invalid_window_days"
        action = "rollback" if rollback else "VACUUM"
        return {key: False, "days_elapsed": None, "reason": f"{reason}; refusing {action}."}

    elapsed = age["evaluated_at"] - instant
    permitted = age["rollback" if rollback else "cleanup"]
    # Legacy options can impose an additional restriction, never lift one.
    if permitted and days != ROLLBACK_WINDOW_DAYS:
        limit = timedelta(days=days)
        permitted = elapsed < limit if rollback else elapsed > limit
    if rollback:
        reason = ("Inside the rollback window." if permitted else
                  "At or past the rollback deadline; rollback is no longer safe.")
    else:
        reason = ("Past the cleanup deadline." if permitted else
                  "Inside the protected interval or at its deadline; refusing VACUUM.")
    return {key: permitted, "days_elapsed": round(elapsed / timedelta(days=1), 2), "reason": reason}
