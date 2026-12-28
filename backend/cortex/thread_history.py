"""Per-thread raw-event history backing ``agent/connect`` replay.

A bounded LRU of ``threadId -> list of raw AG-UI event dicts`` (verbatim
frames, accumulated per run). Pure data structure — no FastAPI / agent
imports, so it stays trivially unit-testable.
"""
from __future__ import annotations

from collections import OrderedDict


class ThreadHistory:
    """threadId -> list of raw AG-UI event dicts (verbatim frames, accumulated per run)."""

    def __init__(self, max_threads: int = 2000, max_frames: int = 4000):
        self._events: "OrderedDict[str, list[dict]]" = OrderedDict()
        self._max_threads = max_threads
        self._max_frames = max_frames

    def append(self, thread_id: str, events: list[dict]) -> None:
        if not thread_id:
            return
        bucket = self._events.setdefault(thread_id, [])
        bucket.extend(events)
        if len(bucket) > self._max_frames:
            del bucket[: len(bucket) - self._max_frames]
        self._events.move_to_end(thread_id)
        if len(self._events) > self._max_threads:
            self._events.popitem(last=False)

    def replace(self, thread_id: str, events: list[dict]) -> None:
        """Publish a complete snapshot in one step after a successful retry."""
        self._events.pop(thread_id, None)
        self.append(thread_id, events)

    def get(self, thread_id: str) -> list[dict]:
        return list(self._events.get(thread_id, []))

    def forget(self, user_id: str, thread_id: str | None = None) -> None:
        prefix = user_id + "\0"
        for key in list(self._events):
            if thread_id is None and key.startswith(prefix + "proj-"):
                continue
            if key.startswith(prefix) and (thread_id is None or key == prefix + thread_id):
                del self._events[key]

    def drop_last_run(self, thread_id: str) -> None:
        """Remove the thread's tail run's frames (from its RUN_STARTED on).

        Used by regenerate runs so a replay shows the regenerated reply
        instead of both. The user-turn frames of that run sit BEFORE its
        RUN_STARTED (the bridge records them first in the same batch), so
        the user's own message survives — only the reply is dropped.

        No-op when the tail run is not the thread's tail — e.g. the last
        user turn is still unanswered (its frames trail the last run) — so
        a user message is never erased.
        """
        bucket = self._events.get(thread_id)
        if not bucket:
            return
        fin_idx = None
        for i in range(len(bucket) - 1, -1, -1):
            if bucket[i].get("type") in ("RUN_FINISHED", "RUN_ERROR"):
                fin_idx = i
                break
        if fin_idx is None:
            return
        run_id = bucket[fin_idx].get("runId")
        # Nothing but frames of this run may trail its RUN_FINISHED.
        for ev in bucket[fin_idx + 1:]:
            if ev.get("runId") != run_id:
                return
        for i in range(fin_idx, -1, -1):
            if bucket[i].get("type") == "RUN_STARTED":
                del bucket[i:]
                return
