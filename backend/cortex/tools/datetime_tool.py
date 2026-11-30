"""Date/time, unit conversion, and calculator tools (mirrors the TS versions)."""
from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone

from langchain_core.tools import tool

WD = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]


def _pad(n: int) -> str:
    return str(n).zfill(2)


def _local_str(d: datetime) -> str:
    # python weekday(): Mon=0..Sun=6; tool weekday: Sun=0..Sat=6
    wd = (d.weekday() + 1) % 7
    return f"{d.year:04d}-{_pad(d.month)}-{_pad(d.day)} {_pad(d.hour)}:{_pad(d.minute)}:{_pad(d.second)} {WD[wd]}"


def _now_local() -> datetime:
    return datetime.now(timezone.utc).astimezone()


def _tz_offset(d: datetime) -> str:
    off = d.utcoffset() or timedelta(0)
    total = int(off.total_seconds() // 60)
    sign = "-" if total < 0 else "+"
    a = abs(total)
    return f"UTC{sign}{a // 60}" + (f":{_pad(a % 60)}" if a % 60 else "")


def _parse_date(s: str):
    t = (s or "").strip()
    if not t:
        return None
    m = re.match(r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$", t)
    if m:
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        h, mi, sec = int(m.group(4) or 0), int(m.group(5) or 0), int(m.group(6) or 0)
        return datetime(y, mo, d, h, mi, sec)
    try:
        return datetime.fromisoformat(t)
    except ValueError:
        return None


@tool
async def date(action: str, base: str | None = None, addDays: int = 0, addWeeks: int = 0,
               addMonths: int = 0, addYears: int = 0, from_: str | None = None, to: str | None = None,
               weekday: int | None = None, toTimezone: str | None = None) -> dict:
    """Date/time helper. Always returns the current server date & time. Also computes:
    (shift) add/subtract days/weeks/months/years to a date, (difference) days between two dates,
    (nextWeekday) the next date that is a given weekday, (timezone) a date in a target IANA
    timezone. Use for "今天/明天/下周一/3天后/两周前", scheduling, or any relative-date math.
    Do not guess dates from memory — call this first.

    Args:
        action: One of now, shift, difference, nextWeekday, timezone.
        base: Date to operate on (ISO like 2026-12-01, or 'YYYY-MM-DD HH:mm'); defaults to now.
        addDays: shift: days to add (negative = subtract).
        addWeeks: shift: weeks to add.
        addMonths: shift: months to add.
        addYears: shift: years to add.
        from_: difference: start date (named from_ because from is reserved).
        to: difference: end date.
        weekday: nextWeekday: target weekday, 0=Sun 1=Mon ... 6=Sat.
        toTimezone: timezone: IANA tz, e.g. Asia/Shanghai, America/New_York.
    """
    now = _now_local()
    out = {"now": _local_str(now), "nowISO": now.isoformat(), "serverTimezone": _tz_offset(now),
           "result": None, "resultISO": None}

    def resolve_base():
        return _parse_date(base) if base else now

    if action == "now":
        out["result"], out["resultISO"] = _local_str(now), now.isoformat()
    elif action == "shift":
        b = resolve_base()
        if not b:
            return {**out, "note": "could not parse base date"}
        d = b
        if addYears:
            d = d.replace(year=d.year + addYears)
        if addMonths:
            mo = d.month - 1 + addMonths
            d = d.replace(year=d.year + mo // 12, month=mo % 12 + 1, day=min(d.day, 28))
        if addWeeks:
            d += timedelta(weeks=addWeeks)
        if addDays:
            d += timedelta(days=addDays)
        out["result"], out["resultISO"] = _local_str(d), d.isoformat()
    elif action == "difference":
        a = _parse_date(from_) if from_ else None
        b = _parse_date(to) if to else None
        if not a or not b:
            return {**out, "note": "difference needs both from and to (parseable dates)"}
        days = round((b - a).total_seconds() / 86_400)
        secs = round((b - a).total_seconds())
        out["result"] = f"{abs(days)} 天（{a:%Y-%m-%d} -> {b:%Y-%m-%d}, 共 {abs(secs)} 秒）"
    elif action == "nextWeekday":
        if weekday is None:
            return {**out, "note": "nextWeekday needs weekday (0=Sun ... 6=Sat)"}
        b = resolve_base()
        if not b:
            return {**out, "note": "could not parse base date"}
        d = b + timedelta(days=1)
        target_py = (weekday - 1) % 7  # convert tool weekday to python weekday
        while d.weekday() != target_py:
            d += timedelta(days=1)
        out["result"] = f"{_local_str(d)}（{b:%Y-%m-%d} 之后最近的一个{WD[weekday]}）"
        out["resultISO"] = d.isoformat()
    elif action == "timezone":
        tz = (toTimezone or "").strip()
        if not tz:
            return {**out, "note": "timezone action needs toTimezone (IANA, e.g. Asia/Shanghai)"}
        b = resolve_base()
        if not b:
            return {**out, "note": "could not parse base date"}
        try:
            from zoneinfo import ZoneInfo
            zdt = b.astimezone(ZoneInfo(tz))
            out["result"] = f"{zdt:%Y-%m-%d %H:%M} ({tz})"
            out["resultISO"] = b.isoformat()
        except Exception:
            return {**out, "note": f"invalid timezone: {tz}"}
    return out
