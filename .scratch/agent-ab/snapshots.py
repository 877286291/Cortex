"""Reconstruct the P3 source before replaying archived comparisons."""
from pathlib import Path
import subprocess


def restore_p10(src):
    if (src / 'agents/quotes.py').exists():
        patch = Path(__file__).resolve().parents[1] / 'agent-p11/before.patch'
        subprocess.run(['patch', '-s', '--batch', '--fuzz=0', '-p1', '-i', str(patch)],
                       cwd=src, check=True)


def restore_p9(src):
    restore_p10(src)
    source = src / 'agents/thinking.py'
    if source.exists() and 'def post_tool_budget(' in source.read_text():
        patch = Path(__file__).resolve().parents[1] / 'agent-p10/before.patch'
        subprocess.run(['patch', '-s', '--batch', '--fuzz=0', '-p1', '-i', str(patch)],
                       cwd=src, check=True)


def restore_p8(src):
    restore_p9(src)
    source = src / 'agents/turn_check.py'
    if source.exists() and 'def read_only_turn(' in source.read_text():
        patch = Path(__file__).resolve().parents[1] / 'agent-p9/before.patch'
        subprocess.run(['patch', '-s', '--batch', '--fuzz=0', '-p1', '-i', str(patch)],
                       cwd=src, check=True)


def restore_p7(src):
    restore_p8(src)
    source = src / 'agents/context_compression.py'
    if source.exists() and 'def _template_delta(' in source.read_text():
        patch = Path(__file__).resolve().parents[1] / 'agent-p8/before.patch'
        subprocess.run(['patch', '-s', '--batch', '--fuzz=0', '-p1', '-i', str(patch)],
                       cwd=src, check=True)


def restore_p6(src):
    restore_p7(src)
    source = src / 'agents/tool_loop.py'
    if source.exists() and 'def stop_reason(' in source.read_text():
        patch = Path(__file__).resolve().parents[1] / 'agent-p7/before.patch'
        subprocess.run(['patch', '-s', '--batch', '--fuzz=0', '-p1', '-i', str(patch)],
                       cwd=src, check=True)


def restore_p5(src):
    restore_p6(src)
    source = src / 'agents/context_compression.py'
    if source.exists() and 'def _reuse_prefix(' in source.read_text():
        patch = Path(__file__).resolve().parents[1] / 'agent-p6/before.patch'
        subprocess.run(['patch', '-s', '--batch', '--fuzz=0', '-p1', '-i', str(patch)],
                       cwd=src, check=True)


def restore_p4(src):
    restore_p5(src)
    if (src / 'agents/output_format.py').is_file():
        patch = Path(__file__).resolve().parents[1] / 'agent-p5/before.patch'
        subprocess.run(['patch', '-s', '--batch', '--fuzz=0', '-p1', '-i', str(patch)],
                       cwd=src, check=True)


def restore_p3(src):
    restore_p4(src)
    calc = src / 'agents/calculation.py'
    if calc.is_file() and 'class RoundedFields:' in calc.read_text():
        patch = Path(__file__).resolve().parents[1] / 'agent-p4/before.patch'
        subprocess.run(['patch', '-s', '--batch', '--fuzz=0', '-p1', '-i', str(patch)],
                       cwd=src, check=True)
