#!/usr/bin/env bash
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
out="$(mktemp -d)"
echo "Output in $out"
cd "$here"
# Independent worker processes, never concurrent arms of one paired task.
( python3 run.py 0 "$out/long.jsonl" && python3 run.py 5 "$out/sources.jsonl" ) &
long=$!
( python3 run.py 1 "$out/files.jsonl" && python3 run.py 4 "$out/loop.jsonl" ) &
files=$!
python3 run.py 2 "$out/research.jsonl" &
research=$!
( python3 probe.py "$out/probe.jsonl" && python3 probe.py "$out/blind.jsonl" --blind && python3 run.py 3 "$out/calc.jsonl" ) &
calc=$!
status=0
for pid in "$long" "$files" "$research" "$calc"; do
    wait "$pid" || status=$?
done
if [ "$status" -ne 0 ]; then exit "$status"; fi
python3 inject.py "$out/injection.jsonl"
cd "$out"
python3 "$here/verify.py"
python3 "$here/verify_replay.py"
python3 "$here/audit_rounding.py"
python3 "$here/analyze.py"
python3 "$here/report.py"
python3 "$here/results.py"
