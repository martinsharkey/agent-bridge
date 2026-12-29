#!/usr/bin/env python3
"""Generic, parameterised enforcing test for the ADLC Backlog.md standard.

Runs against ANY Backlog.md board path:

    python3 test_adlc_board.py --board <path-to-board>

The board path is the directory holding `backlog/config.yml` and
`backlog/tasks/*.md` (a repository root, or a fixture board in the shape of
one). The test reads the task Markdown and config directly, so it needs no
installed Backlog.md CLI — the fixtures in this bundle are plain files.

It enforces the standard exported in FIELD-STANDARD.md:

* config.yml: five standard statuses, the ADLC phase labels, the approval /
  blocked / resolution labels, `epic` type, a non-empty definition of done,
  and the safe-operation settings (filesystem only, no auto-commit, no
  remote operations, no git-hook bypass);
* every task: exactly one ADLC phase label, a native type, a status inside
  the five columns;
* needs-approval tasks: assigned, and in review;
* Done tasks: every AC and DoD ticked (an unticked owner-approval DoD is
  allowed only when its own text records the approval as pending at a named
  gate) and a non-empty final summary;
* no hand-written Markdown sections outside the native section markers in
  any task file (a hand-written section is invisible to the web board).

The ADLC phase set (plan, code and build, test and release, deploy,
operate, monitor) follows the agent development lifecycle as published by
IBM (IBM Think, https://www.ibm.com/think/topics/agent-development-lifecycle-adlc,
retrieved 2026-10-31; facts and URL only under IBM copyright) and,
independently, by LangChain's agent-development-lifecycle documentation
(https://docs.langchain.com/oss/python/langchain/agent-development-lifecycle).

Exit code 0 = the board conforms; 1 = violations, listed on stdout.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover
    sys.exit("PyYAML is required: python3 -m pip install pyyaml")

ADLC_PHASES = ("adlc-plan", "adlc-build", "adlc-test-release",
               "adlc-deploy", "adlc-operate", "adlc-monitor")
STATUSES = ("Backlog", "To Do", "In Progress", "In Review", "Done")
TYPES = ("task", "epic", "bug", "chore", "spike", "enhancement", "feature", "docs")
FLAG_LABELS = ("needs-approval", "blocked", "resolution-wont-do", "resolution-duplicate")
SAFE_FALSE_KEYS = ("auto_commit", "remote_operations", "bypass_git_hooks", "check_active_branches")
ALLOWED_SECTIONS = ("Description", "Acceptance Criteria", "Definition of Done",
                    "Comments", "Implementation Notes", "Implementation Plan",
                    "Final Summary", "Debug Log")
PENDING_OWNER = re.compile(r"owner.*pending|pending.*owner", re.I)


def split_frontmatter(text: str):
    m = re.match(r"^---\n(.*?)\n---\n(.*)$", text, re.S)
    if not m:
        return {}, text
    return yaml.safe_load(m.group(1)) or {}, m.group(2)


def checklist(body: str, heading: str):
    m = re.search(rf"^## {re.escape(heading)}\s*$(.*?)(?=^## |\Z)", body, re.M | re.S)
    if not m:
        return []
    items = []
    for line in m.group(1).splitlines():
        checked = re.match(r"^\s*-\s\[([ xX])\]\s*(.*)$", line)
        if checked:
            items.append((checked.group(1).lower() == "x", checked.group(2).strip()))
    return items


def section_text(body: str, heading: str):
    m = re.search(rf"^## {re.escape(heading)}\s*$(.*?)(?=^## |\Z)", body, re.M | re.S)
    return m.group(1).strip() if m else ""


def check_board(board: Path) -> list[str]:
    errors: list[str] = []
    backlog = board / "backlog"
    config_path = backlog / "config.yml"
    if not config_path.is_file():
        return [f"missing {config_path}"]
    config = yaml.safe_load(config_path.read_text(encoding="utf8")) or {}

    if config.get("statuses") != list(STATUSES):
        errors.append(f"config: statuses {config.get('statuses')!r} != {list(STATUSES)}")
    labels = config.get("labels") or []
    for label in ADLC_PHASES + FLAG_LABELS + ("gate",):
        if label not in labels:
            errors.append(f"config: label {label!r} missing")
    if "epic" not in (config.get("types") or []):
        errors.append("config: type 'epic' missing")
    if not config.get("definition_of_done"):
        errors.append("config: definition_of_done empty")
    if config.get("filesystem_only") is not True:
        errors.append("config: filesystem_only is not true")
    for key in SAFE_FALSE_KEYS:
        if config.get(key) is not False:
            errors.append(f"config: {key} is not false")

    task_files = sorted((backlog / "tasks").glob("*.md"))
    if not task_files:
        errors.append("no task files found under backlog/tasks/")
    for path in task_files:
        fm, body = split_frontmatter(path.read_text(encoding="utf8"))
        tid = fm.get("id", path.name)
        labels = fm.get("labels") or []
        status = fm.get("status")
        phases = [l for l in labels if l in ADLC_PHASES]
        if len(phases) != 1:
            errors.append(f"{tid}: ADLC phase labels {phases} (need exactly one)")
        ttype = fm.get("type")
        if not ttype:
            errors.append(f"{tid}: no native type")
        elif ttype not in TYPES:
            errors.append(f"{tid}: unexpected type {ttype!r}")
        if status not in STATUSES:
            errors.append(f"{tid}: status {status!r} outside the five columns")
        if "needs-approval" in labels:
            if not (fm.get("assignees") or fm.get("assignee")):
                errors.append(f"{tid}: needs-approval without an assignee")
            if status != "In Review":
                errors.append(f"{tid}: needs-approval not In Review")
        if status == "Done":
            for ok, text in checklist(body, "Acceptance Criteria"):
                if not ok:
                    errors.append(f"{tid}: Done with unticked AC: {text!r}")
            for ok, text in checklist(body, "Definition of Done"):
                if not ok and not PENDING_OWNER.search(text):
                    errors.append(f"{tid}: Done with unticked DoD and no recorded "
                                  f"pending-owner annotation: {text!r}")
            if not section_text(body, "Final Summary"):
                errors.append(f"{tid}: Done without a final summary")
        hand_written = re.findall(r"^## (?!" + "|".join(ALLOWED_SECTIONS) + r")",
                                  body, re.M)
        if hand_written:
            errors.append(f"{tid}: hand-written markdown sections outside the "
                          f"native markers")
    return errors


def main() -> int:
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--board", type=Path,
                        default=here / "fixtures" / "board-good",
                        help="path to a board (a repo root or fixture holding "
                             "backlog/config.yml and backlog/tasks/)")
    args = parser.parse_args()
    errors = check_board(args.board.resolve())
    if errors:
        print(f"ADLC board standard violations in {args.board}:")
        for e in errors:
            print(f"  - {e}")
        return 1
    print(f"OK: {args.board} conforms to the ADLC Backlog.md standard.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
