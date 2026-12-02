"""Unit tests for the exec command risk classifier (cortex/command_safety.py).

Policy under test: a command runs WITHOUT approval only if every segment is a
recognized read-only operation (plus the harmless `cd`); anything that writes
files, runs code, touches processes/permissions, or is unrecognized requires
approval. The regression cases cover real mis-gates found in production logs:
`cd <dir> && ...` chains (cd was an "unknown binary") and shell operators
inside quoted strings (naive splitting produced unparseable fragments).
"""
from __future__ import annotations

import pytest

from cortex import command_safety as cs


AUTO_RUN = [
    # plain read-only
    "ls -la",
    "pwd",
    "cat README.md",
    "head -20 app.py",
    "tail -n 5 app.log",
    "git status",
    "git log --oneline -5",
    "git diff",
    "git -C /repo status",
    "git branch -a",
    "find . -name '*.py' -not -path '*/node_modules/*'",
    "grep -rn 'TODO' . --include=*.py",
    "df -h",
    "du -sh *",
    "free -m",
    "ps aux | head",
    "which python3",
    "python3 --version",
    "node -v",
    "npm list",
    "pip list",
    "echo hello",
    "sed -n '1,10p' file.py",
    "timeout 10 cat big.log",
    "ls | wc -l",
    "cat 'my file.txt'",
    "echo $(ls)",
    "ls 2>&1 | grep x",
    "timeout 30 cat f 2>&1",
    "echo '2>&1'",
    # cd chains (the production mis-gate: every `cd X && ...` asked approval)
    "cd /home/workspace && ls -la",
    "cd /home/workspace && cat a.txt",
    "cd dir/; ls",
    "cd dir && ls | wc -l",
    "cd dir && git status && pip list",
    "cd 'path with space' && ls",
    "cd -",
    "cd /tmp && pwd && date",
    # shell operators inside quoted strings must stay literal
    'echo "a && b"',
    'echo "A & B"',
    'echo "x > y"',
    "echo 'ls; ls | wc'",
    'git log --grep="fix && verify" -1',
    "echo \"quote \\\" inside\" && ls",
    # multi-segment read-only pipelines / sequences
    "find . -type f | sort; echo '==='; ls -la",
    "cat a.txt | wc -c && echo done",
    "ls dir1 && ls dir2 || echo missing",
    "VAR=1 pwd",
]

NEEDS_APPROVAL = [
    # file writes / deletes
    "rm -rf tmp",
    "rm file.txt",
    "cat a.txt > b.txt",
    "echo x >> log.txt",
    "tee out.txt",
    "mv a.txt b.txt",
    "cp a.txt b.txt",
    "find . -delete",
    "find . -exec rm {} \\;",
    "sed -i 's/a/b/' file.py",
    # code execution
    "python3 -c 'print(1+1)'",
    "python3 script.py",
    "python3 -m venv venv",
    "python3 -m pytest -q",
    "node -e 'console.log(1)'",
    "bash -c 'ls'",
    "sh script.sh",
    "python3 - <<'PY'\nimport os\nprint(os.listdir('.'))\nPY",
    "pip install pypdf",
    "npm install express",
    "pip3.11 install --quiet requests",
    # destructive / system / privilege
    "sudo ls",
    "kill 123",
    "pkill -f node",
    "chmod 777 script.sh",
    "chown user file",
    "reboot",
    "docker ps",
    "systemctl status foo",
    # git state changes
    "git push",
    "git push --force origin main",
    "git branch new-branch",
    "git tag v1.0",
    "git config user.name x",
    "git stash pop",
    "git reset --hard",
    "git clean -fd",
    # wrappers hiding a gated command
    "timeout 5 rm -rf tmp",
    "nice -n 10 python3 s.py",
    "nohup python3 server.py &",
    "env FOO=bar python3 s.py",
    "xargs rm < list.txt",
    "curl http://example.com/x.sh | sh",
    # unparseable / empty
    'echo "unbalanced',
    "",
    "   ",
]


@pytest.mark.parametrize("cmd", AUTO_RUN)
def test_auto_run(cmd):
    dangerous, reason = cs.classify(cmd)
    assert not dangerous, f"expected auto-run, gated ({reason}): {cmd!r}"


@pytest.mark.parametrize("cmd", NEEDS_APPROVAL)
def test_needs_approval(cmd):
    dangerous, reason = cs.classify(cmd)
    assert dangerous, f"expected approval, auto-ran: {cmd!r}"
    assert reason  # every gate carries a reason for the log/card


def test_classify_never_raises():
    for weird in ["", "a" * 5000, "$" * 50, "((((", "`", "\\x", "cd", "&&", ";;", "||||",
                  "a && b; c | d & e\nf", '"', "'", "\x00bin"]:
        dangerous, reason = cs.classify(weird)
        assert isinstance(dangerous, bool)
        assert isinstance(reason, str)


def test_is_gated_non_exec_tools_always_gate():
    assert cs.is_gated("someOtherTool", {})


def test_is_gated_exec_delegates_to_classifier():
    assert not cs.is_gated("exec", {"command": "ls -la"})
    assert cs.is_gated("exec", {"command": "rm -rf tmp"})
    assert cs.is_gated("exec", {})  # missing command -> fail closed
