"""Risk classification of shell commands for the exec tool.

Policy: fail-closed allowlist. A command runs WITHOUT human approval only if
every segment of it is a recognized read-only operation — no file writes, no
network, no code execution, no process control. Anything unrecognized,
ambiguous, or with side effects requires the user's approval in chat.

Two call sites must agree:

* ``agents/coordinator.py`` — decides whether to emit the
  ``TOOL_APPROVAL_REQUEST`` frame (i.e. whether the user sees a card);
* ``tools/exec_tool.py`` — enforces the actual wait before executing.

Both call :func:`needs_approval`; the tool-side check is the source of truth
(the coordinator only drives the UI), so a false "safe" here would be caught
by the tool... which is why this module is deliberately conservative.
"""
from __future__ import annotations

import re
import shlex

# ── read-only binaries ────────────────────────────────────────────────────
# Binaries that only read files/state and print to stdout. Argument rules for
# the ones with escape hatches live in _ARGS_OK below.
_READ_ONLY_ALWAYS = frozenset({
    "pwd", "whoami", "id", "groups", "tty", "hostname", "uname", "date",
    "cal", "uptime", "nproc", "free", "df", "du", "ps", "which", "whereis",
    "type", "ls", "dir", "ll", "la", "l", "cat", "head", "tail", "less",
    "more", "nl", "wc", "sort", "uniq", "diff", "stat", "file", "grep",
    "egrep", "fgrep", "zgrep", "rg", "tree", "printenv", "echo", "printf",
    "basename", "dirname", "realpath", "readlink", "md5sum", "sha1sum",
    "sha256sum", "cksum", "cut", "tr", "column", "tac", "comm", "join",
    "paste", "seq", "expr", "bc", "true", "false", "test", "[", "pr",
    "clear", "find", "sed", "env",
    # cd only changes the shell's working directory — no file/network/process
    # side effects. Agent commands very often start with `cd <dir> && ...`, so
    # an unknown-binary gate here would ask the user for EVERYTHING.
    "cd",
})

# git subcommands that never write (argument rules below restrict the ones
# that CAN write, e.g. `git branch <name>` creates a ref).
_GIT_READONLY = frozenset({
    "status", "log", "whatchanged", "diff", "show", "ls-files", "rev-parse",
    "describe", "blame", "reflog", "shortlog", "cat-file", "count-objects",
    "show-ref", "name-rev", "fsck", "help", "version",
    "branch", "tag", "remote", "config", "stash", "worktree",
})
_GIT_BRANCH_LIST = frozenset({"-a", "-r", "-v", "-vv", "--all", "--remotes", "--no-color"})
_GIT_REMOTE_LIST = frozenset({"-v", "-v"})


def _args_ok(binary: str, args: list[str]) -> tuple[bool, str]:
    """Per-binary argument rules. Return (ok, reason)."""
    if binary == "find":
        bad = {"-exec", "-execdir", "-ok", "-okdir", "-delete", "-fls", "-fprint", "-fprintf"}
        if any(a in bad for a in args):
            return False, f"find with destructive flag: {next(a for a in args if a in bad)}"
    elif binary == "sed":
        if any(a == "-i" or a.startswith("-i") or a == "--in-place" or a.startswith("--in-place")
               for a in args):
            return False, "sed in-place edit (-i)"
    elif binary == "env":
        # `env FOO=bar` prints vars (safe); `env CMD ...` EXECUTES a command.
        if any(not a.startswith("-") and "=" not in a for a in args):
            return False, "env executing a command"
    elif binary == "git":
        # Skip global flags (and their values, e.g. -C <path>).
        i = 0
        while i < len(args) and args[i].startswith("-"):
            if args[i] in ("-C", "--git-dir", "--work-tree"):
                i += 2
                continue
            i += 1
        if i >= len(args):
            return False, "git without subcommand"
        sub = args[i]
        rest = args[i + 1:]
        if sub not in _GIT_READONLY:
            return False, f"git {sub}"
        if sub == "branch":
            if any(a not in _GIT_BRANCH_LIST for a in rest):
                return False, "git branch (creates/deletes refs)"
        elif sub == "remote":
            if any(a not in _GIT_REMOTE_LIST for a in rest):
                return False, "git remote (modifies remotes)"
        elif sub == "tag":
            if any(not a.startswith("-") for a in rest):
                return False, "git tag (creates/annotates tags)"
        elif sub == "config":
            if not any(a in ("--list", "-l") for a in rest):
                return False, "git config (writes config)"
        elif sub in ("stash", "worktree"):
            if not rest or rest[0] != "list":
                return False, f"git {sub} (modifies state)"
    return True, ""


# Wrappers whose first token is not the command itself.
_WRAPPERS = frozenset({"timeout", "time", "nice", "nohup", "command", "exec"})


def _strip_quotes(s: str) -> str:
    """Replace quoted strings / escapes with spaces (metachar scanning only)."""
    out: list[str] = []
    i, n = 0, len(s)
    while i < n:
        c = s[i]
        if c in ("'", '"'):
            q, i = c, i + 1
            while i < n:
                if q == '"' and s[i] == "\\" and i + 1 < n:
                    i += 2
                    continue
                if s[i] == q:
                    break
                i += 1
            i += 1
            out.append(" ")
        elif c == "\\" and i + 1 < n:
            out.append(" ")
            i += 2
        else:
            out.append(c)
            i += 1
    return "".join(out)


def _scan_metachars(segment: str) -> str | None:
    """Dangerous shell constructs in one segment (quotes already stripped).
    Returns a reason string or None if the segment is clean."""
    if "`" in segment:
        return "command substitution in backticks"
    if ">>" in segment:
        return "file append (>>)"
    if ">(" in segment or "<(" in segment:
        return "process substitution"
    if "<<" in segment:
        return "here-document (can feed code to an interpreter)"
    # Neutralize harmless fd-dups (2>&1, >&2); any remaining '>' writes a file.
    neutralized = re.sub(r"\d*>&\d+", " ", segment)
    neutralized = re.sub(r"(?<!\S)>&\d+", " ", neutralized)
    if ">" in neutralized:
        return "file redirect (>)"
    if "&>" in segment:
        return "bash combined redirect (&>)"
    return None


def _classify_dollar_sub(segment: str) -> str | None:
    """Recursively classify every $(...) inside a segment (quotes stripped)."""
    i = 0
    while (start := segment.find("$(", i)) != -1:
        depth, j = 1, start + 2
        while j < len(segment) and depth:
            if segment.startswith("$(", j):
                depth += 1
                j += 2
            elif segment[j] == ")":
                depth -= 1
                j += 1
            else:
                j += 1
        if depth:
            return "unbalanced $( )"
        dangerous, inner_reason = _full_classify(segment[start + 2:j - 1])
        if dangerous:
            return f"$(...) contains: {inner_reason}"
        i = j
    return None


def _classify_segment(segment: str) -> str | None:
    """Classify one pipeline/sequence segment. Return reason or None."""
    segment = segment.strip()
    if not segment or segment.startswith("#"):
        return None
    meta = _scan_metachars(_strip_quotes(segment))
    if meta:
        return meta
    sub = _classify_dollar_sub(_strip_quotes(segment))
    if sub:
        return sub
    try:
        tokens = shlex.split(segment, comments=True)
    except ValueError:
        return "unparseable segment"
    if not tokens:
        return None
    i = 0
    # Skip leading VAR=value assignments (export to this shell's children).
    while i < len(tokens) and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", tokens[i]):
        i += 1
    if i >= len(tokens):
        return None
    tokens = tokens[i:]
    # Unwrap `timeout 30 CMD ...`, `nice -n 5 CMD ...`, `nohup CMD`, etc.
    while tokens[0] in _WRAPPERS:
        wrapper = tokens[0]
        tokens = tokens[1:]
        if wrapper == "timeout":
            # flags (each takes a value unless it uses =), then the duration
            while tokens and tokens[0].startswith("-"):
                tokens = tokens[1:] if "=" in tokens[0] else tokens[2:]
                if not tokens:
                    break
            if tokens and tokens[0].replace(".", "", 1).isdigit():
                tokens = tokens[1:]
        elif wrapper == "nice":
            while tokens and tokens[0].startswith("-"):
                tokens = tokens[2:] if tokens[0] == "-n" and len(tokens) > 1 else tokens[1:]
        # time / nohup / command / exec: no flags to skip
        if not tokens:
            return "wrapper with no command"
    binary = tokens[0]
    if binary.startswith("/") :
        binary = binary.rsplit("/", 1)[-1]
    elif "/" in binary or binary.startswith("~") or binary.startswith("$HOME"):
        return f"runs a local script/binary path: {tokens[0]}"
    if binary in _WRAPPERS:
        return f"unrecognized wrapper usage: {tokens[0]}"
    if binary in _READ_ONLY_ALWAYS:
        ok, reason = _args_ok(binary, tokens[1:])
        if not ok:
            return reason
        return None
    if binary == "git":
        ok, reason = _args_ok("git", tokens[1:])
        return None if ok else reason
    if binary in ("python", "python2", "python3") or re.match(r"^python3\.\d+$", binary):
        if tokens[1:] in (["--version"], ["-V"], ["-VV"]):
            return None
        return f"{binary} runs code"
    if binary == "node":
        if tokens[1:] in (["-v"], ["--version"], ["-vv"]):
            return None
        return "node runs code"
    if binary in ("npm", "pnpm", "yarn"):
        subargs = [a for a in tokens[1:] if not a.startswith("-")]
        if subargs and subargs[0] in ("version", "list", "ls", "ll"):
            return None
        if not subargs and tokens[1:] in (["-v"], ["--version"]):
            return None
        return f"{binary} ({' '.join(tokens[1:3])}) can install/execute"
    if binary in ("pip", "pip3") or re.match(r"^pip3\.\d+$", binary):
        subargs = [a for a in tokens[1:] if not a.startswith("-")]
        if subargs and subargs[0] in ("list", "freeze", "show"):
            return None
        if not subargs and tokens[1:] in (["--version"], ["-V"]):
            return None
        return f"{binary} ({' '.join(tokens[1:3])}) can install/uninstall"
    # Everything else (rm, cp, mv, mkdir, curl, wget, bash, sh, sudo, awk,
    # vim, xargs, tee, dd, unknown tools, ...): fail closed.
    return f"unrecognized/non-readonly binary: {binary}"


def _split_segments(clean: str) -> list[str]:
    """Split a command line into segments on &&, ||, ;, |, & and newlines.

    Separators INSIDE quoted strings are literal text (`echo "a && b"`), so the
    scan tracks quote state. A naive re.split shatters such segments into
    unparseable fragments and fails closed on perfectly harmless commands.
    """
    segments: list[str] = []
    buf: list[str] = []
    quote = ""
    i, n = 0, len(clean)
    while i < n:
        c = clean[i]
        if quote:
            buf.append(c)
            if quote == '"' and c == "\\" and i + 1 < n:
                buf.append(clean[i + 1])
                i += 2
                continue
            if c == quote:
                quote = ""
            i += 1
            continue
        if c in ("'", '"'):
            quote = c
            buf.append(c)
            i += 1
            continue
        if c == "\\" and i + 1 < n:
            buf.append(clean[i:i + 2])
            i += 2
            continue
        if c in "&|;\n\r":
            segments.append("".join(buf))
            buf = []
        else:
            buf.append(c)
        i += 1
    segments.append("".join(buf))
    return segments


def _full_classify(command: str) -> tuple[bool, str]:
    """Classify a full command line. Return (dangerous, reason)."""
    stripped = command.strip()
    if not stripped:
        return True, "empty command"
    # Backticks: pair them and classify the contents (odd count = fail closed).
    clean = stripped
    bt_count = clean.count("`")
    if bt_count:
        if bt_count % 2:
            return True, "unbalanced backticks"
        while "`" in clean:
            s = clean.find("`")
            e = clean.find("`", s + 1)
            inner = clean[s + 1:e]
            dangerous, reason = _full_classify(inner)
            if dangerous:
                return True, f"backtick substitution contains: {reason}"
            clean = clean[:s] + " " * (e - s + 1) + clean[e + 1:]
        clean = clean.replace("`", " ")
    # Neutralize harmless fd-dups (2>&1, >&2) BEFORE splitting on '&' —
    # otherwise "2>&1" gets chopped into "2>" and looks like a file redirect.
    clean = re.sub(r"\d*>&\d+", " ", clean)
    clean = re.sub(r"(?<!\S)>&\d+", " ", clean)
    # Split into segments on && / || / ; / | / & / newlines.
    segments = _split_segments(clean)
    for seg in segments:
        reason = _classify_segment(seg)
        if reason:
            return True, reason
    return False, "read-only"


def classify(command: str) -> tuple[bool, str]:
    """Return (needs_approval, reason). Fail closed on any doubt."""
    try:
        return _full_classify(command or "")
    except Exception as e:  # noqa: BLE001 - any parse surprise means "ask"
        return True, f"parser error ({type(e).__name__}): {command[:80]!r}"


def needs_approval(command: str) -> bool:
    """The one-line decision used by the coordinator and the exec tool."""
    dangerous, reason = classify(command)
    cmd = (command or "").strip().replace("\n", " ")
    if dangerous:
        print(f"[safety] approval required ({reason}) cmd={cmd[:120]!r}")
    else:
        print(f"[safety] auto-run read-only cmd={cmd[:120]!r}")
    return dangerous


def is_gated(tool_name: str, args) -> bool:
    """Whether a call to a config-gated tool needs the user's approval.

    Non-exec tools gate unconditionally; ``exec`` gates only on commands that
    can change state — read-only commands run straight through. Used by BOTH
    the coordinator (emit the card?) and the tool itself (wait before run?)
    so the two can never disagree.
    """
    if tool_name == "exec":
        return needs_approval(str((args or {}).get("command", "")))
    return True
