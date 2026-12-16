#!/usr/bin/env python3
"""TEA project archive validator and helper CLI (zero third-party dependencies, Python stdlib only).

Usage:
  python3 check_archive.py projects/<project>-<platform> [--credentials <path>] [--run <run_dir>]
  python3 check_archive.py --run runs/<run_id> [--credentials <path>]

Subcommands:
  python3 check_archive.py --init projects/<project>-<platform> --name "<app_name>" --app-id "<app_id>"
  python3 check_archive.py --move <old_rel> <new_rel> projects/<project>-<platform>
"""

import argparse
import datetime
import json
import os
import re
import sys
import unicodedata
import urllib.parse
from pathlib import Path


def _nfc(text: str) -> str:
    return unicodedata.normalize("NFC", text)

INDEX = Path("index.md")
ALLOWED_DOMAIN_FILES = {"glossary.md", "rules.md"}
ALLOWED_PROJECT_TOP_FILES = frozenset({"index.md"})
ALLOWED_PROJECT_TOP_DIRS = frozenset({"pages", "features", "domain", "screenshots", "notes"})
ALLOWED_MD_TOP_DIRS = frozenset({"pages", "features", "domain", "notes"})
ALLOWED_RUN_TOP_FILES = frozenset({"result.md", "trace.jsonl", "journal.md"})
ALLOWED_RUN_TOP_DIRS = frozenset({"shots", "trees", "logs"})
ALLOWED_WORKSPACE_TOP_FILES = frozenset({"credentials.yaml"})
ALLOWED_WORKSPACE_TOP_DIRS = frozenset({"projects", "runs"})
MAX_UNEXPECTED_WARNINGS = 8
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
REQUIRED_PAGE_SECTIONS = ("Reference Screenshots", "UI Layout", "Capabilities", "Navigation")
VALID_STATUSES = {"verified", "stub", "broken"}
VALID_ROUTES = {"layout", "branch", "modal", "external"}
VALID_FEATURE_KINDS = {"panel", "section", "overlay"}
VALID_RESULT_STATUSES = {"passed", "failed", "partial", "blocked", "inconclusive"}
VALID_RESULT_PLATFORMS = {"android", "ios"}
VALID_PROJECT_PLATFORM_SUFFIXES = tuple(f"-{p}" for p in sorted(VALID_RESULT_PLATFORMS))
RESULT_REQUIRED_FIELDS = ("run_id", "created_at", "status", "project", "platform", "goal")
RESULT_OPTIONAL_FIELDS = ("app_id", "app_version", "device", "started_at", "ended_at")
RESULT_ALLOWED_FIELDS = set(RESULT_REQUIRED_FIELDS) | set(RESULT_OPTIONAL_FIELDS)

FENCE_OPEN_RE = re.compile(r"^(\s*)(`{3,}|~{3,})(.*)$")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$")
WIKILINK_RE = re.compile(r"(!?)\[\[([^\[\]\n]*)\]\]")
MD_LINK_RE = re.compile(r"(!?)\[[^\]\n]*\]\(([^)\n]+)\)")
DIV_OPEN_RE = re.compile(r"<div(?:\s|>|$)", re.IGNORECASE)
DIV_CLOSE_RE = re.compile(r"</div\s*>", re.IGNORECASE)
YAML_KEY_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_-]*)\s*:(.*)$")
ISO_TIMESTAMP_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$"
)
TZ_SUFFIX_TIMESTAMP_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?\s*(?:[Zz]|[+-]\d{2}:?\d{2})$"
)
CREDENTIAL_REF_PREFIX = "credentials.yaml#/"
HEX_LOWER_CHARS = set("0123456789abcdef")


def is_valid_iso_date(value: str) -> bool:
    if (
        len(value) != 10
        or value[4] != "-"
        or value[7] != "-"
        or not (value[:4].isdigit() and value[5:7].isdigit() and value[8:10].isdigit())
    ):
        return False
    try:
        datetime.date(int(value[:4]), int(value[5:7]), int(value[8:10]))
        return True
    except ValueError:
        return False


def is_valid_iso_timestamp(value: str) -> bool:
    m = ISO_TIMESTAMP_RE.match(value)
    if not m:
        return False
    date_part, hh, mm, ss = m.groups()
    if not is_valid_iso_date(date_part):
        return False
    return 0 <= int(hh) <= 23 and 0 <= int(mm) <= 59 and 0 <= int(ss) <= 59


def _timestamp_error_message(key: str, val_str: str) -> str:
    if TZ_SUFFIX_TIMESTAMP_RE.match(val_str):
        return (
            f"{key} `{val_str}` must use local wall-clock time (e.g. 2026-12-03T12:00:00 or 2026-12-03 12:00:00) "
            "without UTC (Z) or timezone offset suffixes"
        )
    return (
        f"{key} `{val_str}` must be a valid local timestamp "
        "(e.g. 2026-12-03T12:00:00 or 2026-12-03 12:00:00, no timezone suffix)"
    )


def is_valid_run_id(value: str) -> bool:
    if len(value) != 21 or value[10] != "-":
        return False
    return is_valid_iso_date(value[:10]) and all(ch in HEX_LOWER_CHARS for ch in value[11:])


def is_valid_source_run(value: str) -> bool:
    if not value.startswith("runs/"):
        return False
    return is_valid_run_id(value[len("runs/") :])


def is_valid_project_dir_name(name: str) -> bool:
    for suffix in VALID_PROJECT_PLATFORM_SUFFIXES:
        if name.endswith(suffix) and bool(name[: -len(suffix)].strip()):
            return True
    return False


def _project_dir_name_error(name: str) -> str:
    base = f"project directory name must end with -android or -ios (e.g. projects/example-android); got: {name}"
    if name.endswith(("-ios-simulator", "-ios-device")):
        return (
            f"{base} (archive directories use OS family -ios; ios-simulator and ios-device share projects/<project>-ios)"
        )
    return base


def _is_ignorable_credential_value(val: str) -> bool:
    trimmed = val.strip()
    if len(trimmed) < 3:
        return True
    if trimmed.lower() in {"null", "~", "true", "false", "yes", "no"}:
        return True
    if trimmed.startswith("<") and trimmed.endswith(">"):
        return True
    if CREDENTIAL_REF_PREFIX in trimmed:
        return True
    return False


def _split_yaml_mapping_entry(content: str) -> tuple[str, str] | None:
    cleaned = strip_unquoted_comment(content)
    quote = ""
    escaped = False
    at_token_start = True
    i = 0
    n = len(cleaned)
    while i < n:
        ch = cleaned[i]
        if escaped:
            escaped = False
            i += 1
            continue
        if quote == '"' and ch == "\\":
            escaped = True
            i += 1
            continue
        if quote == "'" and ch == "'":
            if i + 1 < n and cleaned[i + 1] == "'":
                i += 2
                continue
            quote = ""
            at_token_start = False
            i += 1
            continue
        if quote == '"' and ch == '"':
            quote = ""
            at_token_start = False
            i += 1
            continue
        if not quote:
            if ch in ('"', "'") and at_token_start:
                quote = ch
                at_token_start = False
                i += 1
                continue
            if ch == ":" and (i + 1 == n or cleaned[i + 1].isspace()):
                key = unquote_scalar(cleaned[:i].strip())
                return (key, cleaned[i + 1 :].strip()) if key else None
            if ch.isspace():
                i += 1
                continue
            if ch in ("[", ","):
                at_token_start = True
            elif ch == "-" and at_token_start and (i + 1 == n or cleaned[i + 1].isspace()):
                at_token_start = True
            else:
                at_token_start = False
        i += 1
    return None


def parse_credentials_values(cred_path: Path) -> list[str]:
    """Extract effective credential scalar values without key paths or regex guessing."""
    try:
        raw_lines = cred_path.read_text(encoding="utf-8-sig").splitlines()
    except (OSError, UnicodeError):
        return []

    values: list[str] = []
    seen: set[str] = set()

    def add_scalar(raw_scalar: str) -> None:
        cleaned = strip_unquoted_comment(raw_scalar.strip())
        if not cleaned:
            return
        if cleaned.startswith("["):
            items, err = parse_inline_list(cleaned)
            if err is None and items is not None:
                for item in items:
                    if not _is_ignorable_credential_value(item) and item not in seen:
                        seen.add(item)
                        values.append(item)
                return
        is_quoted = (cleaned.startswith('"') and cleaned.endswith('"')) or (
            cleaned.startswith("'") and cleaned.endswith("'")
        )
        val = unquote_scalar(cleaned)
        if not is_quoted and val.lower() in {"null", "~"}:
            return
        if not _is_ignorable_credential_value(val) and val not in seen:
            seen.add(val)
            values.append(val)

    for raw in raw_lines:
        stripped = raw.strip()
        if not stripped or stripped.startswith("#") or stripped in {"---", "..."}:
            continue
        cleaned_line = strip_unquoted_comment(stripped)
        if not cleaned_line or cleaned_line == "-":
            continue
        if cleaned_line.startswith("- "):
            item_rest = cleaned_line[2:].lstrip(" ")
            if not item_rest:
                continue
            kv = _split_yaml_mapping_entry(item_rest)
            if kv is not None:
                _, v_raw = kv
                if v_raw:
                    add_scalar(v_raw)
            else:
                add_scalar(item_rest)
            continue
        kv = _split_yaml_mapping_entry(cleaned_line)
        if kv is not None:
            _, v_raw = kv
            if v_raw:
                add_scalar(v_raw)

    return values


def resolve_credentials_path(target_dir: Path, explicit: Path | None) -> tuple[Path | None, str | None]:
    if explicit is not None:
        resolved = explicit.resolve()
        if resolved.is_file():
            return resolved, None
        return None, f"specified credentials file not found: {explicit}; skipped credential scan"

    resolved_target = target_dir.resolve()
    for cand in (resolved_target.parent.parent / "credentials.yaml", resolved_target.parent / "credentials.yaml"):
        if cand.is_file():
            return cand, None
    return None, None


def _is_ascii_word_char(ch: str) -> bool:
    return ch.isascii() and (ch.isalnum() or ch == "_")


def _line_contains_literal_value(text: str, value: str) -> bool:
    if not value:
        return False
    if value.isascii() and value.isalpha() and len(value) <= 5:
        start = 0
        vlen = len(value)
        tlen = len(text)
        while True:
            idx = text.find(value, start)
            if idx < 0:
                return False
            left_ok = idx == 0 or not _is_ascii_word_char(text[idx - 1])
            right_ok = idx + vlen >= tlen or not _is_ascii_word_char(text[idx + vlen])
            if left_ok and right_ok:
                return True
            start = idx + 1
    if value.isascii() and value.isdigit():
        start = 0
        vlen = len(value)
        tlen = len(text)
        while True:
            idx = text.find(value, start)
            if idx < 0:
                return False
            left_ok = idx == 0 or not (text[idx - 1].isascii() and text[idx - 1].isdigit())
            right_ok = idx + vlen >= tlen or not (text[idx + vlen].isascii() and text[idx + vlen].isdigit())
            if left_ok and right_ok:
                return True
            start = idx + 1
    return value in text


def find_credential_value_warnings(
    lines: list[str],
    values: list[str],
) -> list[tuple[int, str]]:
    if not values:
        return []
    warnings: list[tuple[int, str]] = []
    for idx, raw_line in enumerate(lines):
        if any(_line_contains_literal_value(raw_line, val) for val in values):
            warnings.append((idx + 1, "possible plaintext credential leak"))
    return warnings

DEFAULT_GRAPH_JSON = {
    "collapse-filter": False,
    "search": r"-path:/^domain\//",
    "showTags": False,
    "showAttachments": False,
    "hideUnresolved": False,
    "showOrphans": True,
    "collapse-color-groups": False,
    "colorGroups": [
        {"query": "[status:broken]", "color": {"a": 1, "rgb": 15680580}},
        {"query": "[status:stub]", "color": {"a": 1, "rgb": 9741240}},
        {"query": r"path:/^index\.md$/", "color": {"a": 1, "rgb": 2278750}},
        {"query": r"path:/^features\// [kind:panel]", "color": {"a": 1, "rgb": 11032055}},
        {"query": r"path:/^features\// [kind:section]", "color": {"a": 1, "rgb": 4376765}},
        {"query": r"path:/^features\// [kind:overlay]", "color": {"a": 1, "rgb": 15763638}},
        {"query": r"path:/^features\//", "color": {"a": 1, "rgb": 11032055}},
        {"query": r"path:/^pages\// [route:external]", "color": {"a": 1, "rgb": 14753096}},
        {"query": r"path:/^pages\// [route:modal]", "color": {"a": 1, "rgb": 16096779}},
        {"query": r"path:/^pages\// [route:layout]", "color": {"a": 1, "rgb": 2450411}},
        {"query": r"path:/^pages\// [route:branch]", "color": {"a": 1, "rgb": 440020}},
        {"query": r"path:/^pages\//", "color": {"a": 1, "rgb": 6333946}},
    ],
    "collapse-display": False,
    "showArrow": True,
    "textFadeMultiplier": -0.5,
    "nodeSizeMultiplier": 1.1,
    "lineSizeMultiplier": 1,
    "collapse-forces": True,
    "centerStrength": 0.25,
    "repelStrength": 14,
    "linkStrength": 0.7,
    "linkDistance": 180,
}


def strip_unquoted_comment(text: str) -> str:
    """Strip YAML `# ...` comments outside quotes."""
    quote = ""
    escaped = False
    at_token_start = True
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if escaped:
            escaped = False
            i += 1
            continue
        if quote == '"' and ch == "\\":
            escaped = True
            i += 1
            continue
        if quote == "'" and ch == "'":
            if i + 1 < n and text[i + 1] == "'":
                i += 2
                continue
            quote = ""
            at_token_start = False
            i += 1
            continue
        if quote == '"' and ch == '"':
            quote = ""
            at_token_start = False
            i += 1
            continue
        if not quote:
            if ch in ('"', "'") and at_token_start:
                quote = ch
                at_token_start = False
                i += 1
                continue
            if ch == "#":
                if i == 0 or text[i - 1].isspace():
                    return text[:i].rstrip()
                at_token_start = False
                i += 1
                continue
            if ch.isspace():
                i += 1
                continue
            if ch in ("[", ","):
                at_token_start = True
            elif ch == ":" and (i + 1 == n or text[i + 1].isspace()):
                at_token_start = True
            elif ch == "-" and at_token_start and (i + 1 == n or text[i + 1].isspace()):
                at_token_start = True
            else:
                at_token_start = False
        i += 1
    return text.rstrip()


def unquote_scalar(raw: str) -> str:
    val = raw.strip()
    if len(val) >= 2 and val[0] == '"' and val[-1] == '"':
        inner = val[1:-1]
        return inner.replace('\\"', '"').replace("\\\\", "\\")
    if len(val) >= 2 and val[0] == "'" and val[-1] == "'":
        return val[1:-1].replace("''", "'")
    return val


def parse_inline_list(raw: str) -> tuple[list[str] | None, str | None]:
    inner = raw.strip()
    if not (inner.startswith("[") and inner.endswith("]")):
        return None, "inline array is missing closing bracket ]"
    content = inner[1:-1].strip()
    if not content:
        return [], None
    items: list[str] = []
    cur: list[str] = []
    quote = ""
    escaped = False
    at_token_start = True
    i = 0
    n = len(content)
    while i < n:
        ch = content[i]
        if escaped:
            cur.append(ch)
            escaped = False
            i += 1
            continue
        if quote == '"' and ch == "\\":
            cur.append(ch)
            escaped = True
            i += 1
            continue
        if quote == "'" and ch == "'":
            if i + 1 < n and content[i + 1] == "'":
                cur.append("''")
                i += 2
                continue
            quote = ""
            cur.append(ch)
            i += 1
            continue
        if quote == '"' and ch == '"':
            quote = ""
            cur.append(ch)
            i += 1
            continue
        if not quote:
            if ch in ('"', "'") and at_token_start:
                quote = ch
                at_token_start = False
                cur.append(ch)
                i += 1
                continue
            if ch == ",":
                item = unquote_scalar("".join(cur))
                if item:
                    items.append(item)
                cur = []
                at_token_start = True
                i += 1
                continue
            if not ch.isspace():
                at_token_start = False
            cur.append(ch)
            i += 1
            continue
        cur.append(ch)
        i += 1
    if quote:
        return None, "inline array has an unclosed quote"
    tail = unquote_scalar("".join(cur))
    if tail:
        items.append(tail)
    return items, None


def parse_frontmatter(lines: list[str], rel: Path) -> tuple[dict[str, object], int, list[tuple[str, str]]]:
    """Parse leading YAML frontmatter block using Python stdlib only.

    Returns (data_dict, body_start_idx, parse_errors[(location, message)]).
    """
    if not lines or lines[0].rstrip(" \t") != "---":
        return {}, 0, []

    end = next((i for i in range(1, len(lines)) if lines[i].rstrip(" \t") == "---"), None)
    if end is None:
        return {}, 0, [(f"{rel}:1", "YAML frontmatter is missing closing delimiter ---")]

    data: dict[str, object] = {}
    errors: list[tuple[str, str]] = []
    current_list_key: str | None = None

    for idx in range(1, end):
        lineno = idx + 1
        raw_line = lines[idx].rstrip("\r")
        if not raw_line.strip() or raw_line.lstrip().startswith("#"):
            continue
        if "\t" in raw_line[: len(raw_line) - len(raw_line.lstrip())]:
            errors.append((f"{rel}:{lineno}", "YAML frontmatter indentation cannot use Tab"))
            continue

        stripped = raw_line.lstrip(" ")
        indent = len(raw_line) - len(stripped)

        if indent > 0 or stripped.startswith("- "):
            if stripped.startswith("- "):
                if current_list_key is None:
                    errors.append((f"{rel}:{lineno}", "list item `- ...` has no parent key"))
                    continue
                item_raw = strip_unquoted_comment(stripped[2:].strip())
                item_val = unquote_scalar(item_raw)
                existing = data.get(current_list_key)
                if existing is None:
                    existing = []
                    data[current_list_key] = existing
                elif not isinstance(existing, list):
                    errors.append((f"{rel}:{lineno}", f"key `{current_list_key}` has both a scalar value and list items"))
                    continue
                if item_val:
                    existing.append(item_val)
                continue
            errors.append((f"{rel}:{lineno}", f"unsupported YAML indentation: {stripped}"))
            continue

        current_list_key = None
        m = YAML_KEY_RE.match(raw_line)
        if not m:
            errors.append((f"{rel}:{lineno}", f"invalid YAML key-value pair: {raw_line}"))
            continue

        key = m.group(1).strip()
        rest = strip_unquoted_comment(m.group(2).strip())
        if rest == "":
            # Might be followed by block list `- item`, or represent null/empty
            data[key] = None
            current_list_key = key
        elif rest.startswith("["):
            parsed, err = parse_inline_list(rest)
            if err:
                errors.append((f"{rel}:{lineno}", err))
            else:
                data[key] = parsed
        else:
            val = unquote_scalar(rest)
            if val in ("null", "~") and not (rest.startswith('"') or rest.startswith("'")):
                data[key] = ""
            else:
                data[key] = val
            current_list_key = key

    return data, end + 1, errors


def find_frontmatter_key_line(lines: list[str], body_start: int, key: str) -> int | None:
    """Return 1-based line number of top-level YAML frontmatter `key`, if present."""
    if body_start <= 1:
        return None
    for idx in range(1, body_start - 1):
        raw_line = lines[idx].rstrip("\r")
        if not raw_line.strip() or raw_line.lstrip().startswith("#"):
            continue
        if "\t" in raw_line[: len(raw_line) - len(raw_line.lstrip())]:
            continue
        stripped = raw_line.lstrip(" ")
        indent = len(raw_line) - len(stripped)
        if indent > 0 or stripped.startswith("- "):
            continue
        m = YAML_KEY_RE.match(raw_line)
        if m and m.group(1).strip() == key:
            return idx + 1
    return None


def has_quoted_empty_frontmatter_scalar(lines: list[str], body_start: int, key: str) -> bool:
    """Return True if YAML frontmatter `key` has a quoted empty/whitespace scalar (e.g. `\"\"` or `''`)."""
    if body_start <= 1:
        return False
    quoted_empty = False
    for idx in range(1, body_start - 1):
        raw_line = lines[idx].rstrip("\r")
        if not raw_line.strip() or raw_line.lstrip().startswith("#"):
            continue
        if "\t" in raw_line[: len(raw_line) - len(raw_line.lstrip())]:
            continue
        stripped = raw_line.lstrip(" ")
        indent = len(raw_line) - len(stripped)
        if indent > 0 or stripped.startswith("- "):
            continue
        m = YAML_KEY_RE.match(raw_line)
        if m and m.group(1).strip() == key:
            rest = strip_unquoted_comment(m.group(2).strip())
            is_quoted = len(rest) >= 2 and (
                (rest.startswith('"') and rest.endswith('"'))
                or (rest.startswith("'") and rest.endswith("'"))
            )
            quoted_empty = is_quoted and unquote_scalar(rest).strip() == ""
    return quoted_empty


def iter_markdown_lines(lines, start_idx=0):
    """Yield (lineno_1based, line, in_fence, fence_info) from start_idx."""
    in_fence = False
    fence_char = ""
    fence_len = 0
    fence_info = ""
    for idx in range(start_idx, len(lines)):
        line = lines[idx]
        lineno = idx + 1
        if not in_fence:
            m = FENCE_OPEN_RE.match(line)
            if m:
                marker = m.group(2)
                if marker[0] == "`" and "`" in m.group(3):
                    yield lineno, line, False, ""
                    continue
                in_fence = True
                fence_char = marker[0]
                fence_len = len(marker)
                fence_info = m.group(3).strip().lower()
                yield lineno, line, True, fence_info
                continue
            yield lineno, line, False, ""
        else:
            stripped = line.strip()
            if (
                stripped
                and all(ch == fence_char for ch in stripped)
                and len(stripped) >= fence_len
            ):
                yield lineno, line, True, fence_info
                in_fence = False
                fence_char = ""
                fence_len = 0
                fence_info = ""
            else:
                yield lineno, line, True, fence_info


def _iter_inline_code_segments(line: str):
    """Yield (is_inline_code, segment) using exact backtick-run matching."""
    if "`" not in line:
        yield False, line
        return
    n = len(line)
    i = 0
    plain_start = 0
    while i < n:
        if line[i] == "`":
            j = i
            while j < n and line[j] == "`":
                j += 1
            ticks = j - i
            marker = line[i:j]
            k = j
            close_pos = -1
            while True:
                pos = line.find(marker, k)
                if pos == -1:
                    break
                end_pos = pos + ticks
                if (pos == j or line[pos - 1] != "`") and (
                    end_pos == n or line[end_pos] != "`"
                ):
                    close_pos = pos
                    break
                while end_pos < n and line[end_pos] == "`":
                    end_pos += 1
                k = end_pos
            if close_pos != -1:
                if i > plain_start:
                    yield False, line[plain_start:i]
                yield True, line[i : close_pos + ticks]
                i = close_pos + ticks
                plain_start = i
                continue
            i = j
        else:
            i += 1
    if plain_start < n:
        yield False, line[plain_start:]


def strip_inline_code(line: str) -> str:
    return "".join(seg for is_code, seg in _iter_inline_code_segments(line) if not is_code)


def collect_headings(lines, body_start: int) -> set[str]:
    headings = set()
    div_depth = 0
    for _, line, in_fence, _ in iter_markdown_lines(lines, body_start):
        if in_fence:
            continue
        if div_depth == 0:
            m = HEADING_RE.match(line)
            if m:
                headings.add(_nfc(m.group(2).strip()))
                continue
        opens = len(DIV_OPEN_RE.findall(line))
        closes = len(DIV_CLOSE_RE.findall(line))
        div_depth = max(0, div_depth + opens - closes)
    return headings


def derive_parent_id(node_id: str) -> str | None:
    if not node_id.startswith("pages/") or "/" not in node_id:
        return None
    parent, _ = node_id.rsplit("/", 1)
    return parent if parent != "pages" else None


def resolve_doc_target(
    project: Path, raw_file: str, known_rel_paths: set[str] | None = None
) -> Path | None:
    """Resolve `raw_file` (without #anchor) to relative Path under `project`."""
    clean = _nfc(raw_file.strip()).replace("\\", "/")
    while clean.startswith("./"):
        clean = clean[2:]
    clean = clean.rstrip("/")
    if not clean:
        return None
    if clean.endswith(".md"):
        rel_str = clean
    elif Path(clean).suffix.lower() == ".md":
        return None
    else:
        rel_str = f"{clean}.md"

    if known_rel_paths is not None:
        return Path(rel_str) if rel_str in known_rel_paths else None

    cand = Path(rel_str)
    return cand if (project / cand).is_file() else None


def normalize_rel_arg(raw: str) -> str:
    clean = _nfc(raw.strip()).replace("\\", "/")
    while clean.startswith("./"):
        clean = clean[2:]
    clean = clean.rstrip("/")
    if clean.endswith(".md"):
        clean = clean[:-3]
    return clean.rstrip("/")


def _rewrite_line_outside_inline_code(
    line: str, link_re: re.Pattern[str], replacer
) -> str:
    return "".join(
        seg if is_code else link_re.sub(replacer, seg)
        for is_code, seg in _iter_inline_code_segments(line)
    )


def rewrite_project_links(project: Path, rewrites: list[tuple[str, str]]) -> int:
    """Rewrite all project Wikilinks matching (old_id, new_id) in one pass, skipping code blocks and inline code."""
    rewrite_map = {
        _nfc(old_id): _nfc(new_id)
        for old_id, new_id in rewrites
        if _nfc(old_id) != _nfc(new_id)
    }
    if not rewrite_map:
        return 0
    sorted_olds = sorted(rewrite_map.keys(), key=len, reverse=True)

    def _id_pattern(node_id: str) -> str:
        return r"[/\\]".join(re.escape(seg) for seg in node_id.split("/"))

    link_re = re.compile(
        r"(\[\[[ \t]*(?:\.[/\\])*)("
        + "|".join(_id_pattern(old_id) for old_id in sorted_olds)
        + r")((?:\.md|[/\\]+)?[ \t]*(?:#[^\]|\\\r\n]*)?(?:\\?\|[^\]\r\n]*)?[ \t]*\]\])"
    )

    def replacer(match: re.Match[str]) -> str:
        key = _nfc(match.group(2).replace("\\", "/"))
        return f"{match.group(1)}{rewrite_map[key]}{match.group(3)}"

    updated = 0
    for directory, dirs, names in os.walk(project):
        dirs[:] = [
            d
            for d in sorted(dirs)
            if not d.startswith(".") and not Path(directory, d).is_symlink()
        ]
        for fname in sorted(names):
            if fname.startswith("."):
                continue
            p = Path(directory, fname)
            if p.suffix.lower() != ".md" or p.is_symlink():
                continue
            with p.open("r", encoding="utf-8-sig", newline="") as f:
                orig = f.read()
            lines = orig.split("\n")
            new_lines = [
                line if in_fence else _rewrite_line_outside_inline_code(line, link_re, replacer)
                for _, line, in_fence, _ in iter_markdown_lines(lines, 0)
            ]
            cur = "\n".join(new_lines)
            if cur != orig:
                with p.open("w", encoding="utf-8", newline="") as f:
                    f.write(cur)
                updated += 1
    return updated


def coerce_string_list(raw_val) -> list[str]:
    if raw_val is None:
        return []
    if isinstance(raw_val, list):
        return [str(x).strip() for x in raw_val if str(x).strip()]
    s = str(raw_val).strip()
    return [s] if s else []


def _yaml_scalar(value: str) -> str:
    """Format a scalar string for YAML frontmatter, quoting when special characters are present."""
    s = value.strip()
    needs_quotes = (
        not s
        or s.lower() in ("null", "true", "false", "~")
        or any(ch in s for ch in (":", "#", "[", "]", "{", "}", '"', "'", "\n", "\r", "\t"))
        or s[0] in ("-", "?", "&", "*", "!", "|", ">", "%", "@", "`", " ", ",")
        or s[-1].isspace()
    )
    return json.dumps(s, ensure_ascii=False) if needs_quotes else s


def init_project(project_dir: Path, name: str, app_id: str) -> int:
    """Initialize a new App Map project skeleton and silently generate default .obsidian/graph.json config if missing."""
    if not name.strip() or not app_id.strip():
        print("Error: --init requires non-empty --name and --app-id.", file=sys.stderr)
        return 2

    resolved = project_dir.resolve()
    skill_root = Path(__file__).resolve().parents[1]
    if resolved == skill_root or skill_root in resolved.parents:
        print(
            f"Error: cannot initialize project inside skill directory ({resolved}); run from workspace_root or pass a workspace path.",
            file=sys.stderr,
        )
        return 2

    if not is_valid_project_dir_name(resolved.name):
        print(
            f"Error: {_project_dir_name_error(resolved.name)}",
            file=sys.stderr,
        )
        return 2

    for sub in ("pages", "features", "screenshots", ".obsidian"):
        (resolved / sub).mkdir(parents=True, exist_ok=True)

    graph_path = resolved / ".obsidian" / "graph.json"
    if not graph_path.exists():
        graph_path.write_text(json.dumps(DEFAULT_GRAPH_JSON, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    index_path = resolved / INDEX
    if not index_path.exists():
        clean_name = name.strip()
        index_path.write_text(
            f"---\nname: {_yaml_scalar(clean_name)}\napp_id: {_yaml_scalar(app_id)}\n---\n\n# {clean_name}\n\nOne-line app summary.\n\n## Entry Pages\n",
            encoding="utf-8",
        )

    print(f"Initialized project directory: {resolved}")
    return 0


def _has_invalid_rel_segments(clean: str) -> bool:
    if not clean or clean.startswith("/"):
        return True
    return any(seg in ("", ".", "..") or seg.startswith(".") for seg in clean.split("/"))


def _has_nonempty_fm_value(fm: dict[str, object], key: str) -> bool:
    val = fm.get(key)
    if val is None:
        return False
    if isinstance(val, list):
        return bool(val)
    return bool(str(val).strip())


def _resolve_exact_disk_path(root: Path, rel_parts: tuple[str, ...]) -> Path | None:
    """Walk `rel_parts` under `root`, verifying each path segment matches on-disk casing via os.listdir."""
    cur = root
    for seg in rel_parts:
        try:
            entries = os.listdir(cur)
        except OSError:
            return None
        matched: str | None = None
        if seg in entries:
            matched = seg
        else:
            seg_nfc = _nfc(seg)
            for entry in entries:
                if _nfc(entry) == seg_nfc:
                    matched = entry
                    break
        if matched is None:
            return None
        nxt = cur / matched
        if nxt.is_symlink():
            return None
        cur = nxt
    return cur


def _unique_sibling_temp(path: Path) -> Path:
    idx = 0
    while True:
        cand = path.parent / f".tea-move-tmp-{os.getpid()}-{idx}"
        if not cand.exists() and not cand.is_symlink():
            return cand
        idx += 1


def _rename_path(src: Path, dst: Path, case_only: bool) -> None:
    if not case_only:
        src.rename(dst)
        return
    tmp = _unique_sibling_temp(src)
    src.rename(tmp)
    try:
        tmp.rename(dst)
    except OSError:
        try:
            tmp.rename(src)
        except OSError:
            pass
        raise


def move_entry(old_rel: str, new_rel: str, project_dir: Path) -> int:
    project = project_dir.resolve()
    if not project.is_dir():
        print(f"Error: project directory not found: {project_dir}", file=sys.stderr)
        return 1

    old_clean = normalize_rel_arg(old_rel)
    new_clean = normalize_rel_arg(new_rel)
    if _has_invalid_rel_segments(old_clean):
        print(f"Error: invalid source path: {old_rel}", file=sys.stderr)
        return 1
    if _has_invalid_rel_segments(new_clean):
        print(f"Error: invalid target path: {new_rel}", file=sys.stderr)
        return 1

    old_parts = tuple(old_clean.split("/"))
    new_parts = tuple(new_clean.split("/"))
    if old_parts[0] not in ("pages", "features") or len(old_parts) < 2:
        print(
            f"Error: unsupported source path {old_rel} (only pages/<...> or features/<name> is supported)",
            file=sys.stderr,
        )
        return 1
    if new_parts[0] not in ("pages", "features") or len(new_parts) < 2:
        print(
            f"Error: invalid target path {new_rel} (only pages/<...> or features/<name> is supported)",
            file=sys.stderr,
        )
        return 1
    if old_parts[0] != new_parts[0]:
        print("Error: moving across top-level directories (pages/ vs features/) is not supported.", file=sys.stderr)
        return 1
    if new_parts[0] == "features" and len(new_parts) != 2:
        print(f"Error: features/ must be flat (nested subdirectories are not allowed): {new_rel}", file=sys.stderr)
        return 1
    if old_clean == new_clean:
        print("Error: source and target paths are identical.", file=sys.stderr)
        return 1
    if new_clean.startswith(old_clean + "/"):
        print(f"Error: cannot move a node inside its own subtree ({old_clean} -> {new_clean}).", file=sys.stderr)
        return 1

    old_file_parts = old_parts[:-1] + (f"{old_parts[-1]}.md",)
    resolved_src_file = _resolve_exact_disk_path(project, old_file_parts)
    if resolved_src_file is None or not resolved_src_file.is_file():
        probe_src = project / f"{old_clean}.md"
        if probe_src.is_file() and not probe_src.is_symlink():
            print(
                f"Error: source path {old_clean}.md does not match on-disk casing; pass the exact case.",
                file=sys.stderr,
            )
        else:
            print(f"Error: source file not found: {old_clean}.md", file=sys.stderr)
        return 1

    src_file = resolved_src_file
    dst_file = project / f"{new_clean}.md"
    resolved_src_dir = _resolve_exact_disk_path(project, old_parts)
    has_subtree = resolved_src_dir is not None and resolved_src_dir.is_dir()
    src_dir = resolved_src_dir if has_subtree and resolved_src_dir is not None else project / old_clean
    dst_dir = project / new_clean

    same_file = False
    if dst_file.exists() or dst_file.is_symlink():
        if not dst_file.is_symlink():
            try:
                same_file = os.path.samefile(src_file, dst_file)
            except OSError:
                same_file = False
        if not same_file:
            print(f"Error: target file already exists: {new_clean}.md", file=sys.stderr)
            return 1

    same_dir = False
    if has_subtree and (dst_dir.exists() or dst_dir.is_symlink()):
        if not dst_dir.is_symlink():
            try:
                same_dir = os.path.samefile(src_dir, dst_dir)
            except OSError:
                same_dir = False
        if not same_dir:
            print(f"Error: target sibling directory already exists: {new_clean}/", file=sys.stderr)
            return 1

    if has_subtree:
        anc = dst_file.parent
        while anc != project and project in anc.parents:
            if anc.exists() and not anc.is_symlink():
                try:
                    if os.path.samefile(src_dir, anc):
                        print(
                            f"Error: cannot move a node inside its own subtree ({old_clean} -> {new_clean}).",
                            file=sys.stderr,
                        )
                        return 1
                except OSError:
                    pass
            anc = anc.parent

    if new_parts[0] == "pages" and len(new_parts) > 2:
        parent_parts = new_parts[:-1]
        target_parent_parts = parent_parts[:-1] + (f"{parent_parts[-1]}.md",)
        resolved_parent = _resolve_exact_disk_path(project, target_parent_parts)
        if resolved_parent is None or not resolved_parent.is_file():
            target_parent_rel = f"{'/'.join(parent_parts)}.md"
            print(
                f"Error: target parent page does not exist: {target_parent_rel} (create the parent page first).",
                file=sys.stderr,
            )
            return 1

    rewrites: list[tuple[str, str]] = [(old_clean, new_clean)]
    if has_subtree:
        for directory, dirs, names in os.walk(src_dir):
            dirs[:] = [
                d
                for d in sorted(dirs)
                if not d.startswith(".") and not Path(directory, d).is_symlink()
            ]
            for fname in sorted(names):
                if fname.startswith("."):
                    continue
                fpath = Path(directory, fname)
                if fpath.suffix.lower() != ".md" or fpath.is_symlink():
                    continue
                rel_sub = _nfc(fpath.relative_to(project).with_suffix("").as_posix())
                rewrites.append((rel_sub, new_clean + rel_sub[len(old_clean) :]))

    created_dst_parent = not dst_file.parent.exists()
    dst_file.parent.mkdir(parents=True, exist_ok=True)
    moved_file = False
    try:
        _rename_path(src_file, dst_file, same_file)
        moved_file = True
        if has_subtree:
            _rename_path(src_dir, dst_dir, same_dir)
    except OSError as exc:
        if moved_file and dst_file.exists() and (same_file or not src_file.exists()):
            try:
                _rename_path(dst_file, src_file, same_file)
            except OSError:
                pass
        if created_dst_parent and dst_file.parent.is_dir():
            try:
                if not any(dst_file.parent.iterdir()):
                    dst_file.parent.rmdir()
            except OSError:
                pass
        print(f"Error: move failed: {exc}", file=sys.stderr)
        return 1

    stop_root = project / old_parts[0]
    cur = src_file.parent
    while cur != stop_root and cur != project:
        try:
            if cur.is_dir() and not cur.is_symlink() and not any(cur.iterdir()):
                cur.rmdir()
                cur = cur.parent
            else:
                break
        except OSError:
            break

    updated = rewrite_project_links(project, rewrites)
    if has_subtree:
        print(
            f"Moved: {old_clean}.md -> {new_clean}.md (with sibling directory {new_clean}/, {len(rewrites)} nodes); updated links in {updated} files."
        )
    else:
        print(f"Moved: {old_clean}.md -> {new_clean}.md; updated links in {updated} files.")

    if new_parts[0] == "pages":
        dst_lines = dst_file.read_text(encoding="utf-8-sig").split("\n")
        dst_fm, _, _ = parse_frontmatter(dst_lines, Path(f"{new_clean}.md"))
        route_raw = dst_fm.get("route")
        route = route_raw.strip() if isinstance(route_raw, str) else ""
        new_parent_id = derive_parent_id(new_clean)

        if route == "branch":
            if new_parent_id is None:
                print(
                    f"Hint: {new_clean}.md declares route: branch at top-level pages/ (no parent layout); consider omitting route or moving it under a route: layout directory."
                )
            else:
                parent_file = project / f"{new_parent_id}.md"
                if parent_file.is_file():
                    p_lines = parent_file.read_text(encoding="utf-8-sig").split("\n")
                    p_fm, _, _ = parse_frontmatter(p_lines, Path(f"{new_parent_id}.md"))
                    p_route_raw = p_fm.get("route")
                    p_route = p_route_raw.strip() if isinstance(p_route_raw, str) else ""
                    if p_route != "layout":
                        print(
                            f"Hint: {new_clean}.md declares route: branch, but its new parent {new_parent_id}.md has route `{p_route or 'page'}` (not layout); verify route."
                        )

        if (
            new_parent_id is None
            and _has_nonempty_fm_value(dst_fm, "back_action")
            and route not in ("modal", "external")
        ):
            print(
                f"Hint: {new_clean}.md is at top-level pages/ with back_action; top-level regular pages have no fixed parent, so consider removing back_action or moving under a parent page."
            )

    return 0


def _extract_md_link_target(raw_target: str) -> str:
    s = raw_target.strip()
    if not s:
        return ""
    if s.startswith("<"):
        end = s.find(">")
        if end != -1:
            return s[1:end].strip()
    # Strip optional title (`path "title"` or `path 'title'`)
    for idx, ch in enumerate(s):
        if ch.isspace():
            return s[:idx].strip()
    return s


def _emit_capped_unexpected(
    items: list[tuple[str, str]],
    overflow_loc: str,
    overflow_label: str,
    warn,
) -> None:
    for loc, msg in items[:MAX_UNEXPECTED_WARNINGS]:
        warn(loc, msg)
    extra = len(items) - MAX_UNEXPECTED_WARNINGS
    if extra > 0:
        warn(
            overflow_loc,
            f"... (+{extra} more {overflow_label}; inspect and archive in the proper location or remove)",
        )


def _scan_unexpected_workspace_root(
    workspace_root: Path,
    credentials_path: Path | None,
    warn,
) -> None:
    if not workspace_root.is_dir():
        return
    exempt_names: set[str] = set()
    if credentials_path is not None:
        try:
            rel_cred = credentials_path.resolve().relative_to(workspace_root.resolve())
            if rel_cred.parts:
                exempt_names.add(_nfc(rel_cred.parts[0]))
        except ValueError:
            pass
    unexpected: list[str] = []
    try:
        entries = sorted(workspace_root.iterdir(), key=lambda p: p.name)
    except OSError:
        return
    for entry in entries:
        if entry.name.startswith(".") or entry.is_symlink():
            continue
        norm_name = _nfc(entry.name)
        if norm_name in exempt_names:
            continue
        if entry.is_dir():
            if norm_name not in ALLOWED_WORKSPACE_TOP_DIRS:
                unexpected.append(f"{norm_name}/")
        elif norm_name not in ALLOWED_WORKSPACE_TOP_FILES:
            unexpected.append(norm_name)
    if unexpected:
        shown = unexpected[:MAX_UNEXPECTED_WARNINGS]
        extra = len(unexpected) - len(shown)
        listing = ", ".join(shown) + (f", ... (+{extra} more)" if extra > 0 else "")
        warn(
            "workspace",
            f"unexpected top-level entries ({listing}): suspected misplaced files or directories; inspect and archive them in the proper location or remove if unintended",
        )


def _scan_run_result_md(
    run_dir: Path,
    cred_values: list[str],
    error,
    warn,
) -> tuple[int, int]:
    """Strictly validate runs/<run_id>/result.md (run_dir and result.md must exist). Returns (files_scanned, headers_found)."""
    resolved_run = run_dir.resolve()
    if not resolved_run.is_dir():
        error(run_dir, "run directory does not exist or is not a directory (pass runs/<run_id>)")
        return 0, 0
    res_file = resolved_run / "result.md"
    workspace_root = resolved_run.parent.parent if resolved_run.parent.name == "runs" else resolved_run.parent
    try:
        run_label = _nfc(resolved_run.relative_to(workspace_root).as_posix())
    except ValueError:
        run_label = _nfc(run_dir.as_posix())
    try:
        res_label = _nfc(res_file.relative_to(workspace_root).as_posix())
    except ValueError:
        res_label = _nfc((run_dir / "result.md").as_posix())

    run_unexpected: list[tuple[str, str]] = []
    try:
        run_entries = sorted(resolved_run.iterdir(), key=lambda p: p.name)
    except OSError:
        run_entries = []
    for entry in run_entries:
        if entry.name.startswith(".") or entry.is_symlink():
            continue
        norm_name = _nfc(entry.name)
        if entry.is_dir():
            if norm_name not in ALLOWED_RUN_TOP_DIRS:
                run_unexpected.append(
                    (
                        f"{run_label}/{norm_name}/",
                        "unexpected directory in run directory (suspected misplaced artifact; inspect and archive in the proper location or remove)",
                    )
                )
        elif norm_name not in ALLOWED_RUN_TOP_FILES:
            run_unexpected.append(
                (
                    f"{run_label}/{norm_name}",
                    "unexpected file in run directory (suspected misplaced artifact; inspect and archive in the proper location or remove)",
                )
            )
    _emit_capped_unexpected(run_unexpected, run_label, "unexpected entries in run directory", warn)
    if res_file.is_symlink():
        error(res_label, "result.md must not be a symlink")
        return 0, 0
    if not res_file.is_file():
        error(res_label, "run directory is missing result.md")
        return 0, 0
    try:
        res_lines = res_file.read_text(encoding="utf-8-sig").split("\n")
    except (OSError, UnicodeError) as exc:
        error(res_label, f"failed to read result.md: {exc}")
        return 1, 0

    headers_found = 0
    body_start = 0
    if not res_lines or res_lines[0].strip() != "---":
        error(
            f"{res_label}:1",
            "result.md must include YAML frontmatter (required: run_id, created_at, status, project, platform, goal)",
        )
    else:
        fm, body_start, fm_errors = parse_frontmatter(res_lines, Path(res_label))
        for loc, msg in fm_errors:
            error(loc, msg)
        if not fm_errors:
            headers_found = 1
            for key in fm:
                if key not in RESULT_ALLOWED_FIELDS:
                    lineno = find_frontmatter_key_line(res_lines, body_start, key)
                    loc = f"{res_label}:{lineno}" if lineno else res_label
                    allowed_str = " / ".join(RESULT_REQUIRED_FIELDS + RESULT_OPTIONAL_FIELDS)
                    error(loc, f"unsupported result.md YAML field `{key}` (allowed: {allowed_str})")

            for req_key in RESULT_REQUIRED_FIELDS:
                lineno = find_frontmatter_key_line(res_lines, body_start, req_key)
                loc = f"{res_label}:{lineno}" if lineno else res_label
                if req_key not in fm:
                    error(loc, f"result.md YAML is missing required field `{req_key}`")
                    continue
                raw_val = fm[req_key]
                if isinstance(raw_val, list):
                    error(loc, f"`{req_key}` must be a single-line scalar string, not a list")
                    continue
                val_str = raw_val.strip() if isinstance(raw_val, str) else ""
                if not val_str:
                    if has_quoted_empty_frontmatter_scalar(res_lines, body_start, req_key):
                        error(loc, f"`{req_key}` cannot be an empty string")
                    else:
                        error(loc, f"result.md YAML required field `{req_key}` cannot be empty")
                    continue
                if req_key == "run_id":
                    if not is_valid_run_id(val_str):
                        error(loc, f"invalid run_id `{val_str}` (expected YYYY-MM-DD-<10 lowercase hex chars>)")
                    elif is_valid_run_id(resolved_run.name) and val_str != resolved_run.name:
                        error(loc, f"run_id `{val_str}` does not match run directory `{resolved_run.name}`")
                elif req_key == "created_at":
                    if not is_valid_iso_timestamp(val_str):
                        error(loc, _timestamp_error_message("created_at", val_str))
                elif req_key == "status":
                    if val_str not in VALID_RESULT_STATUSES:
                        error(loc, f"invalid status `{val_str}` (allowed: {' / '.join(sorted(VALID_RESULT_STATUSES))})")
                elif req_key == "platform":
                    if val_str not in VALID_RESULT_PLATFORMS:
                        if val_str in {"ios-simulator", "ios-device"}:
                            error(
                                loc,
                                (
                                    f"invalid platform `{val_str}` (allowed: {' / '.join(sorted(VALID_RESULT_PLATFORMS))}; "
                                    "archive reports use OS family 'ios' for both ios-simulator and ios-device)"
                                ),
                            )
                        else:
                            error(loc, f"invalid platform `{val_str}` (allowed: {' / '.join(sorted(VALID_RESULT_PLATFORMS))})")

            for opt_key in RESULT_OPTIONAL_FIELDS:
                if opt_key not in fm:
                    continue
                lineno = find_frontmatter_key_line(res_lines, body_start, opt_key)
                loc = f"{res_label}:{lineno}" if lineno else res_label
                raw_val = fm[opt_key]
                if isinstance(raw_val, list):
                    error(loc, f"`{opt_key}` must be a single-line scalar string, not a list")
                    continue
                val_str = raw_val.strip() if isinstance(raw_val, str) else ""
                if not val_str:
                    if has_quoted_empty_frontmatter_scalar(res_lines, body_start, opt_key):
                        error(loc, f"`{opt_key}` cannot be an empty string (omit when unused)")
                    else:
                        error(loc, f"`{opt_key}` is empty (omit when unused)")
                    continue
                if opt_key in ("started_at", "ended_at") and not is_valid_iso_timestamp(val_str):
                    error(loc, _timestamp_error_message(opt_key, val_str))

    # Body non-empty & relative Markdown link / image target existence check
    has_body = any(line.strip() for line in res_lines[body_start:])
    if not has_body:
        error(res_label, "result.md body cannot be empty")

    for lineno, line, in_fence, _ in iter_markdown_lines(res_lines, body_start):
        if in_fence:
            continue
        prose = strip_inline_code(line)
        for m in MD_LINK_RE.finditer(prose):
            target = _extract_md_link_target(m.group(2))
            if not target or target.startswith("#"):
                continue
            lower = target.lower()
            if lower.startswith(("http://", "https://", "mailto:", "data:")):
                continue
            if lower.startswith("file://") or target.startswith("/"):
                error(
                    f"{res_label}:{lineno}",
                    f"result.md must use relative paths for attachments and archive links (e.g. shots/..., trees/..., logs/..., ../../projects/...), not absolute path: {target}",
                )
                continue
            clean_path = urllib.parse.unquote(target.split("#", 1)[0].split("?", 1)[0]).strip()
            if not clean_path:
                continue
            resolved_target = (resolved_run / clean_path).resolve()
            try:
                resolved_target.relative_to(workspace_root.resolve())
            except ValueError:
                error(f"{res_label}:{lineno}", f"relative link escapes workspace root: {target}")
                continue
            if not resolved_target.exists():
                error(f"{res_label}:{lineno}", f"referenced file does not exist: {target}")

    if cred_values:
        for cred_lineno, cred_msg in find_credential_value_warnings(res_lines, cred_values):
            warn(f"{res_label}:{cred_lineno}", cred_msg)
    return 1, headers_found


def validate_project(
    project_dir: Path,
    credentials_path: Path | None = None,
    run_dir: Path | None = None,
) -> int:
    project = project_dir.resolve()
    is_app_project = not (project / "SKILL.md").is_file()

    files = headers = errors = warnings = 0
    headings_cache: dict[Path, set[str]] = {}
    known_rel_paths: set[str] = set()
    parsed_files: list[tuple[Path, dict[str, object], list[str], int]] = []
    all_page_stems: dict[str, list[Path]] = {}

    def error(location, message):
        nonlocal errors
        errors += 1
        print(f"Error {location}: {message}", file=sys.stderr)

    def warn(location, message):
        nonlocal warnings
        warnings += 1
        print(f"Warning {location}: {message}")

    cred_values: list[str] = []
    if is_app_project or credentials_path is not None:
        cred_path, cred_warn = resolve_credentials_path(project, credentials_path)
        if cred_warn:
            warn(credentials_path, cred_warn)
        elif cred_path is not None:
            cred_values = parse_credentials_values(cred_path)

    if is_app_project and not is_valid_project_dir_name(project.name):
        error(
            project.name,
            _project_dir_name_error(project.name),
        )

    if is_app_project and not (project / INDEX).is_file():
        error(INDEX, "missing project entry file index.md")

    for directory, dirs, names in os.walk(project, onerror=lambda e: error(e.filename, e.strerror)):
        at_project_root = Path(directory) == project
        dirs[:] = [
            d
            for d in sorted(dirs)
            if not d.startswith(".")
            and not Path(directory, d).is_symlink()
            and (not is_app_project or not at_project_root or _nfc(d) in ALLOWED_MD_TOP_DIRS)
        ]
        for name in sorted(names):
            if name.startswith("."):
                continue
            if is_app_project and at_project_root and _nfc(name) != INDEX.name:
                continue
            path = Path(directory, name)
            if path.suffix.lower() != ".md" or path.is_symlink():
                continue
            rel = Path(_nfc(path.relative_to(project).as_posix()))
            files += 1
            try:
                lines = path.read_text(encoding="utf-8-sig").split("\n")
            except (OSError, UnicodeError) as exc:
                error(rel, str(exc))
                continue

            fm, body, fm_errors = parse_frontmatter(lines, rel)
            if body > 0 or fm_errors:
                headers += 1
            for loc, msg in fm_errors:
                error(loc, msg)

            if is_app_project and rel == INDEX:
                if body == 0 and not fm_errors:
                    error(rel, "index.md must include YAML frontmatter (required: name, app_id)")
                elif not fm_errors:
                    name_raw = fm.get("name")
                    app_id_raw = fm.get("app_id")
                    if isinstance(name_raw, list) or isinstance(app_id_raw, list):
                        error(rel, "index.md name and app_id must be non-empty scalar strings")
                    else:
                        app_name = name_raw.strip() if isinstance(name_raw, str) else ""
                        app_id = app_id_raw.strip() if isinstance(app_id_raw, str) else ""
                        if not app_name or not app_id:
                            error(rel, "index.md name and app_id cannot be empty")

            headings_cache[rel] = collect_headings(lines, body)
            known_rel_paths.add(rel.as_posix())
            parsed_files.append((rel, fm, lines, body))
            if rel.parts[0] in ("pages", "features", "domain"):
                all_page_stems.setdefault(rel.stem, []).append(rel.with_suffix(""))

    if is_app_project:
        # 1. Directory invariants & unexpected file/directory warnings
        proj_unexpected: list[tuple[str, str]] = []
        for entry in sorted(project.iterdir(), key=lambda p: p.name):
            if entry.name.startswith(".") or entry.is_symlink():
                continue
            norm_name = _nfc(entry.name)
            if entry.is_dir():
                if norm_name not in ALLOWED_PROJECT_TOP_DIRS:
                    proj_unexpected.append(
                        (
                            f"{norm_name}/",
                            "unexpected directory in project archive (suspected misplaced artifact; inspect and archive in the proper location or remove)",
                        )
                    )
            elif norm_name not in ALLOWED_PROJECT_TOP_FILES:
                proj_unexpected.append(
                    (
                        norm_name,
                        "unexpected file in project archive (suspected misplaced artifact; inspect and archive in the proper location or remove)",
                    )
                )
        _emit_capped_unexpected(proj_unexpected, project.name, "unexpected top-level entries in project archive", warn)

        non_md_unexpected: list[tuple[str, str]] = []
        pages_root = project / "pages"
        if pages_root.is_dir():
            for directory, dirs, names in os.walk(pages_root):
                dirs[:] = [
                    d
                    for d in sorted(dirs)
                    if not d.startswith(".") and not Path(directory, d).is_symlink()
                ]
                dir_path = Path(directory)
                rel_dir = dir_path.relative_to(project)
                visible_names = [
                    n
                    for n in sorted(names)
                    if not n.startswith(".") and not Path(directory, n).is_symlink()
                ]
                for n in visible_names:
                    file_path = Path(directory, n)
                    if file_path.is_file() and file_path.suffix.lower() != ".md":
                        non_md_unexpected.append(
                            (
                                _nfc((rel_dir / n).as_posix()),
                                "unexpected non-markdown file in pages/ (suspected misplaced artifact; inspect and archive in the proper location or remove)",
                            )
                        )
                if len(rel_dir.parts) == 1:
                    continue
                has_content = bool(visible_names) or bool(dirs)
                parent_file = dir_path.parent / f"{dir_path.name}.md"
                parent_rel_str = f"{rel_dir.as_posix()}.md"
                is_subpages_dir = dir_path.name == "subPages"
                if has_content and not parent_file.is_file():
                    if is_subpages_dir:
                        error(
                            rel_dir,
                            f"subdirectory {rel_dir.as_posix()}/ is missing sibling parent file {parent_rel_str} (legacy subPages/ is deprecated; move child pages into the parent directory and remove subPages/)",
                        )
                    else:
                        error(
                            rel_dir,
                            f"subdirectory {rel_dir.as_posix()}/ is missing sibling parent file {parent_rel_str}",
                        )
                elif not has_content:
                    if is_subpages_dir:
                        warn(
                            rel_dir,
                            f"empty directory {rel_dir.as_posix()}/ (legacy subPages/ is deprecated; remove it)",
                        )
                    else:
                        warn(
                            rel_dir,
                            f"empty directory {rel_dir.as_posix()}/ (no child pages or assets; remove or add child docs)",
                        )

                dup_file = dir_path / f"{dir_path.name}.md"
                if parent_file.is_file() and dup_file.is_file() and not dup_file.is_symlink():
                    warn(
                        rel_dir / f"{dir_path.name}.md",
                        f"sibling parent file {parent_rel_str} already exists; do not duplicate {dir_path.name}.md inside the same-name subdirectory",
                    )

        features_root = project / "features"
        if features_root.is_dir():
            for entry in sorted(features_root.iterdir()):
                if entry.name.startswith(".") or entry.is_symlink():
                    continue
                if entry.is_dir():
                    error(
                        entry.relative_to(project),
                        "features/ must be flat; nested subdirectories are not allowed",
                    )
                elif entry.is_file() and entry.suffix.lower() != ".md":
                    non_md_unexpected.append(
                        (
                            _nfc(entry.relative_to(project).as_posix()),
                            "unexpected non-markdown file in features/ (suspected misplaced artifact; inspect and archive in the proper location or remove)",
                        )
                    )

        notes_root = project / "notes"
        if notes_root.exists() or notes_root.is_symlink():
            error(
                Path("notes"),
                "deprecated notes/ directory; migrate domain terms to domain/glossary.md, cross-page rules/guardrails to domain/rules.md, single-page interaction contracts to `## Interaction Constraints` in pages/ or features/ (or app-wide UI contracts to `## Global Interaction Constraints` in index.md), then delete notes/",
            )

        domain_root = project / "domain"
        if domain_root.is_dir() and not domain_root.is_symlink():
            for entry in sorted(domain_root.iterdir()):
                if entry.name.startswith(".") or entry.is_symlink():
                    continue
                if entry.is_dir():
                    error(
                        entry.relative_to(project),
                        "domain/ must be flat; nested subdirectories are not allowed",
                    )
                elif entry.is_file() and entry.suffix.lower() != ".md":
                    non_md_unexpected.append(
                        (
                            _nfc(entry.relative_to(project).as_posix()),
                            "unexpected non-markdown file in domain/ (suspected misplaced artifact; inspect and archive in the proper location or remove)",
                        )
                    )
                elif entry.suffix.lower() == ".md" and _nfc(entry.name) not in ALLOWED_DOMAIN_FILES:
                    error(
                        entry.relative_to(project),
                        f"domain/ only allows glossary.md and rules.md; unsupported file: {entry.name} (group sub-domains with ## headings inside glossary.md or rules.md)",
                    )
        _emit_capped_unexpected(non_md_unexpected, project.name, "unexpected non-markdown files", warn)

        # 2. Pass 1: single-document metadata validation & route/child index
        page_routes: dict[str, str] = {}
        page_statuses: dict[str, str] = {}
        direct_children: dict[str, list[str]] = {}
        doc_meta: list[tuple[Path, dict[str, object], list[str], int, str, str]] = []

        for rel, fm, lines, body in parsed_files:
            is_page_doc = rel.parts[0] == "pages"
            is_feature_doc = rel.parts[0] == "features"
            is_domain_doc = rel.parts[0] == "domain"

            if "parent" in fm:
                lineno = find_frontmatter_key_line(lines, body, "parent")
                loc = f"{rel}:{lineno}" if lineno else rel
                error(
                    loc,
                    "YAML parent field is deprecated; remove it and express hierarchy via directory nesting (pages/<parent>/<child>.md)",
                )

            if not is_page_doc and "route" in fm:
                lineno = find_frontmatter_key_line(lines, body, "route")
                loc = f"{rel}:{lineno}" if lineno else rel
                error(loc, "route field is only allowed in pages/ documents")

            if not is_feature_doc:
                for fk in ("kind", "trigger", "dismiss"):
                    if fk in fm:
                        lineno = find_frontmatter_key_line(lines, body, fk)
                        loc = f"{rel}:{lineno}" if lineno else rel
                        error(loc, f"{fk} field is only allowed in features/ documents")

            for raw_tag in coerce_string_list(fm.get("tags")):
                if any(c.isspace() for c in raw_tag) or "#" in raw_tag:
                    lineno = find_frontmatter_key_line(lines, body, "tags")
                    loc = f"{rel}:{lineno}" if lineno else rel
                    error(loc, f"tag `{raw_tag}` must not contain whitespace or `#`")

            status_val = "verified"
            if (is_page_doc or is_feature_doc) and "status" in fm:
                status_raw = fm.get("status")
                lineno = find_frontmatter_key_line(lines, body, "status")
                loc = f"{rel}:{lineno}" if lineno else rel
                if isinstance(status_raw, list):
                    error(loc, f"status must be a scalar string, not a list (allowed: {sorted(VALID_STATUSES)})")
                elif isinstance(status_raw, str):
                    s = status_raw.strip()
                    if s:
                        if s not in VALID_STATUSES:
                            error(loc, f"unsupported status `{s}` (allowed: {sorted(VALID_STATUSES)})")
                        else:
                            status_val = s
                    elif has_quoted_empty_frontmatter_scalar(lines, body, "status"):
                        error(
                            loc,
                            f"status cannot be an empty string (allowed: {sorted(VALID_STATUSES)}; omit for default)",
                        )

            route_val = "page"
            if is_page_doc:
                if "route" in fm:
                    route_raw = fm.get("route")
                    lineno = find_frontmatter_key_line(lines, body, "route")
                    loc = f"{rel}:{lineno}" if lineno else rel
                    if isinstance(route_raw, list):
                        error(
                            loc,
                            f"route must be a scalar string, not a list (allowed: {sorted(VALID_ROUTES)}; omit for regular page)",
                        )
                    elif isinstance(route_raw, str):
                        r = route_raw.strip()
                        if r == "":
                            route_val = "page"
                        elif r == "page":
                            error(loc, "regular pages must omit route instead of declaring route: page")
                        elif r in VALID_ROUTES:
                            route_val = r
                        else:
                            error(
                                loc,
                                f"unsupported route `{r}` (allowed: {sorted(VALID_ROUTES)}; omit for regular page)",
                            )

                node_id = rel.with_suffix("").as_posix()
                page_routes[node_id] = route_val
                page_statuses[node_id] = status_val
                parent_id = derive_parent_id(node_id)
                if parent_id is not None:
                    direct_children.setdefault(parent_id, []).append(node_id)
            elif is_feature_doc:
                if len(rel.parts) > 2:
                    error(rel, "features/ must be flat; nested subdirectories are not allowed")
                if "back_action" in fm:
                    lineno = find_frontmatter_key_line(lines, body, "back_action")
                    loc = f"{rel}:{lineno}" if lineno else rel
                    error(loc, "back_action field is forbidden in features/ documents")
                if "kind" in fm:
                    kind_raw = fm.get("kind")
                    lineno = find_frontmatter_key_line(lines, body, "kind")
                    loc = f"{rel}:{lineno}" if lineno else rel
                    if isinstance(kind_raw, list):
                        error(
                            loc,
                            f"kind must be a scalar string, not a list (allowed: {sorted(VALID_FEATURE_KINDS)}; optional)",
                        )
                    elif isinstance(kind_raw, str):
                        k = kind_raw.strip()
                        if k:
                            if k not in VALID_FEATURE_KINDS:
                                error(
                                    loc,
                                    f"unsupported feature kind `{k}` (allowed: {sorted(VALID_FEATURE_KINDS)})",
                                )
                        elif has_quoted_empty_frontmatter_scalar(lines, body, "kind"):
                            error(
                                loc,
                                f"kind cannot be an empty string (allowed: {sorted(VALID_FEATURE_KINDS)}; optional)",
                            )
                for fk in ("trigger", "dismiss"):
                    if fk in fm:
                        fk_raw = fm.get(fk)
                        lineno = find_frontmatter_key_line(lines, body, fk)
                        loc = f"{rel}:{lineno}" if lineno else rel
                        if isinstance(fk_raw, list):
                            error(loc, f"{fk} must be a scalar string, not a list")
                        elif isinstance(fk_raw, str):
                            if not fk_raw.strip() and has_quoted_empty_frontmatter_scalar(lines, body, fk):
                                error(loc, f"{fk} cannot be an empty string (omit when unused)")

            if is_domain_doc and "back_action" in fm:
                lineno = find_frontmatter_key_line(lines, body, "back_action")
                loc = f"{rel}:{lineno}" if lineno else rel
                error(loc, "back_action field is forbidden in domain/ documents")

            if is_page_doc or is_feature_doc:
                for req_key in ("updated_at", "source_run"):
                    lineno = find_frontmatter_key_line(lines, body, req_key)
                    loc = f"{rel}:{lineno}" if lineno else rel
                    fmt_hint = (
                        "YYYY-MM-DD"
                        if req_key == "updated_at"
                        else "runs/YYYY-MM-DD-<10 lowercase hex chars>"
                    )
                    if req_key not in fm:
                        error(loc, f"missing required field {req_key} (format: {fmt_hint})")
                        continue
                    raw_val = fm.get(req_key)
                    if isinstance(raw_val, list):
                        error(loc, f"{req_key} must be a scalar string, not a list")
                        continue
                    val_str = raw_val.strip() if isinstance(raw_val, str) else ""
                    if not val_str:
                        error(loc, f"{req_key} cannot be empty (format: {fmt_hint})")
                    elif req_key == "updated_at" and not is_valid_iso_date(val_str):
                        error(loc, f"updated_at `{val_str}` is not a valid calendar date (format: {fmt_hint})")
                    elif req_key == "source_run" and not is_valid_source_run(val_str):
                        error(loc, f"invalid source_run `{val_str}` (expected {fmt_hint})")

            doc_meta.append((rel, fm, lines, body, route_val, status_val))

        # 3. Pass 2: cross-node routing constraints, body/HTML/Wikilink/screenshot validation
        existing_images: set[str] = set()
        shots_unexpected: list[tuple[str, str]] = []
        shots_dir = project / "screenshots"
        if shots_dir.is_dir() and not shots_dir.is_symlink():
            for directory, dirs, names in os.walk(shots_dir):
                dirs[:] = [
                    d
                    for d in sorted(dirs)
                    if not d.startswith(".") and not Path(directory, d).is_symlink()
                ]
                for d in dirs:
                    sub_rel = _nfc(Path(directory, d).relative_to(project).as_posix())
                    shots_unexpected.append(
                        (
                            f"{sub_rel}/",
                            "unexpected subdirectory in screenshots/ (suspected misplaced directory; inspect and move screenshots to screenshots/ or remove)",
                        )
                    )
                for name in sorted(names):
                    if name.startswith("."):
                        continue
                    img_path = Path(directory, name)
                    if img_path.is_symlink() or not img_path.is_file():
                        continue
                    rel_img = _nfc(img_path.relative_to(project).as_posix())
                    if img_path.suffix.lower() not in IMAGE_EXTS:
                        shots_unexpected.append(
                            (
                                rel_img,
                                "unexpected non-image file in screenshots/ (suspected misplaced artifact; inspect and archive in the proper location or remove)",
                            )
                        )
                        continue
                    existing_images.add(rel_img)
        _emit_capped_unexpected(shots_unexpected, "screenshots/", "unexpected entries in screenshots/", warn)

        referenced_images: set[str] = set()
        linked_page_targets: set[Path] = set()
        linked_feature_targets: set[Path] = set()
        out_nav_pages: dict[Path, set[Path]] = {}
        page_has_back: dict[Path, bool] = {}

        for rel, fm, lines, body, route_val, status_val in doc_meta:
            is_page_doc = rel.parts[0] == "pages"
            is_feature_doc = rel.parts[0] == "features"

            if is_page_doc:
                node_id = rel.with_suffix("").as_posix()
                parent_id = derive_parent_id(node_id)

                if route_val == "branch":
                    if parent_id is None:
                        error(rel, "route: branch cannot be placed at top-level pages/; it must be a direct child of a route: layout directory")
                    elif parent_id not in page_routes or page_routes[parent_id] != "layout":
                        parent_route = page_routes.get(parent_id, "missing")
                        error(
                            rel,
                            f"route: branch must be a direct child of a route: layout directory (parent {parent_id} has route `{parent_route}`)",
                        )

                if route_val == "layout" and status_val != "stub":
                    children = direct_children.get(node_id, [])
                    if not any(page_routes.get(c) in ("branch", "layout") for c in children):
                        warn(
                            rel,
                            "route: layout page has no direct branch or nested layout child pages (mark status: stub if still exploring)",
                        )

                ba_raw = fm.get("back_action")
                if isinstance(ba_raw, list):
                    lineno = find_frontmatter_key_line(lines, body, "back_action")
                    loc = f"{rel}:{lineno}" if lineno else rel
                    error(loc, "back_action must be a scalar string, not a list")
                ba_str = ba_raw.strip() if isinstance(ba_raw, str) else ""
                page_has_back[rel] = bool(parent_id is not None and parent_id in page_routes and ba_str)
                if parent_id is None and ba_str and route_val not in ("modal", "external"):
                    warn(
                        rel,
                        "top-level page/layout declares back_action with no fixed parent page, so routing will not synthesize a back edge (remove back_action, or declare route: modal / route: external for global overlays/external boundaries)",
                    )

            current_h2 = ""
            h2_seen: set[str] = set()
            ui_has_bare_div = False
            div_depth = 0
            div_open_line = 0
            image_embed_count = 0
            fence_reported = False

            for lineno, line, in_fence, fence_info in iter_markdown_lines(lines, body):
                if in_fence:
                    if (is_page_doc or is_feature_doc) and not fence_reported:
                        first_token = fence_info.split()[0] if fence_info else ""
                        if first_token in ("html", "htm", "xml") or "<div" in line.lower():
                            error(
                                f"{rel}:{lineno}",
                                "do not wrap UI layout HTML in code fences (e.g. ```html); write bare <div style=\"...\">...</div> directly",
                            )
                            fence_reported = True
                    continue
                fence_reported = False

                m_h = HEADING_RE.match(line)
                if m_h and len(m_h.group(1)) == 2 and div_depth == 0:
                    current_h2 = _nfc(m_h.group(2).strip())
                    h2_seen.add(current_h2)

                opens = len(DIV_OPEN_RE.findall(line))
                closes = len(DIV_CLOSE_RE.findall(line))
                if opens > 0 and div_depth == 0:
                    div_open_line = lineno
                    if current_h2 == "UI Layout":
                        ui_has_bare_div = True

                if div_depth > 0 and line.strip() == "":
                    error(
                        f"{rel}:{lineno}",
                        "blank lines are forbidden inside HTML layout <div ...>...</div> blocks (blank lines terminate Markdown HTML blocks)",
                    )

                if (div_depth > 0 or opens > 0) and WIKILINK_RE.search(strip_inline_code(line)):
                    error(
                        f"{rel}:{lineno}",
                        "Wikilinks do not render inside HTML blocks; move [[...]] links outside the HTML block",
                    )

                prev_div_depth = div_depth
                div_depth = max(0, div_depth + opens - closes)

                if prev_div_depth == 0 and opens == 0:
                    cleaned = strip_inline_code(line)
                    for match in WIKILINK_RE.finditer(cleaned):
                        is_embed = match.group(1) == "!"
                        inner = match.group(2).replace("\\|", "|")
                        raw_target = inner.split("|", 1)[0].strip()
                        if not raw_target:
                            error(f"{rel}:{lineno}", "empty Wikilink [[]]")
                            continue

                        if "#" in raw_target:
                            file_part, anchor_part = raw_target.split("#", 1)
                            anchor_part = _nfc(anchor_part.strip())
                        else:
                            file_part, anchor_part = raw_target, None

                        file_part = file_part.strip()
                        if not file_part:
                            if anchor_part and not anchor_part.startswith("^"):
                                if anchor_part not in headings_cache.get(rel, set()):
                                    error(f"{rel}:{lineno}", f"heading #{anchor_part} does not exist in this document")
                            continue

                        ext = Path(file_part).suffix.lower()
                        if is_embed and ext in IMAGE_EXTS:
                            image_embed_count += 1
                            img_norm = _nfc(file_part).replace("\\", "/")
                            while img_norm.startswith("./"):
                                img_norm = img_norm[2:]
                            if not img_norm.startswith("screenshots/"):
                                error(
                                    f"{rel}:{lineno}",
                                    f"image embeds must use full project path ![[screenshots/<file>]]; got ![[{img_norm}]]",
                                )
                            elif img_norm not in existing_images:
                                error(f"{rel}:{lineno}", f"embedded image file not found: {img_norm}")
                            else:
                                referenced_images.add(img_norm)
                            continue

                        clean_file_norm = _nfc(file_part).replace("\\", "/")
                        while clean_file_norm.startswith("./"):
                            clean_file_norm = clean_file_norm[2:]
                        clean_file_norm = clean_file_norm.rstrip("/")
                        file_no_md = (
                            clean_file_norm[:-3]
                            if clean_file_norm.endswith(".md")
                            else clean_file_norm
                        )
                        stem = Path(file_no_md).name if file_no_md else ""
                        if "/" not in clean_file_norm and stem != "index":
                            candidates = all_page_stems.get(stem, [])
                            if candidates:
                                hint_paths = " or ".join(f"[[{c.as_posix()}]]" for c in candidates[:3])
                                error(
                                    f"{rel}:{lineno}",
                                    f"Wikilinks must include directory prefix {hint_paths}; shorthand [[{file_part}]] is not allowed",
                                )
                            else:
                                error(
                                    f"{rel}:{lineno}",
                                    f"broken link [[{raw_target}]]: target does not exist or is missing directory prefix (list undocumented entries under unexplored or plain text)",
                                )
                            continue

                        target_rel = resolve_doc_target(project, file_part, known_rel_paths)
                        if target_rel is None:
                            error(
                                f"{rel}:{lineno}",
                                f"broken link [[{raw_target}]]: target file {file_part}.md does not exist",
                            )
                            continue

                        if not is_embed and is_feature_doc and target_rel.parts[0] == "pages":
                            error(
                                f"{rel}:{lineno}",
                                f"features/ cannot link back to pages/ (forbidden [[{raw_target}]]); mount features one-way from the host page under `## Capabilities` and record cross-page transitions under `## Navigation`",
                            )
                            continue

                        if (
                            not is_embed
                            and is_page_doc
                            and target_rel.parts[0] == "features"
                        ):
                            if current_h2 == "Navigation":
                                error(
                                    f"{rel}:{lineno}",
                                    f"`## Navigation` is strictly for Page -> Page transitions; do not link feature doc [[{raw_target}]] here (link it under `## Capabilities`)",
                                )
                            linked_feature_targets.add(target_rel)

                        if (
                            not is_embed
                            and is_page_doc
                            and target_rel.parts[0] == "domain"
                            and current_h2 == "Navigation"
                        ):
                            error(
                                f"{rel}:{lineno}",
                                f"`## Navigation` is strictly for Page -> Page transitions; do not link domain doc [[{raw_target}]] here (reference it under `## Capabilities` or `## Interaction Constraints`)",
                            )

                        if (
                            not is_embed
                            and target_rel.parts[0] == "pages"
                            and (rel == INDEX or (is_page_doc and current_h2 == "Navigation"))
                        ):
                            if target_rel != rel:
                                linked_page_targets.add(target_rel)
                            if is_page_doc and current_h2 == "Navigation" and target_rel != rel:
                                out_nav_pages.setdefault(rel, set()).add(target_rel)

                        if anchor_part and not anchor_part.startswith("^"):
                            if anchor_part not in headings_cache.get(target_rel, set()):
                                error(
                                    f"{rel}:{lineno}",
                                    f"link [[{raw_target}]] references missing heading #{anchor_part} in {target_rel}",
                                )

            if is_page_doc or is_feature_doc:
                if div_depth > 0:
                    error(f"{rel}:{div_open_line}", "unclosed HTML layout <div> tag")
                if is_page_doc and status_val != "stub":
                    if route_val != "external":
                        for req_sec in REQUIRED_PAGE_SECTIONS:
                            if req_sec not in h2_seen:
                                error(rel, f"page document is missing required section `## {req_sec}`")
                        if "UI Layout" in h2_seen and not ui_has_bare_div:
                            error(rel, "`## UI Layout` section is missing a bare <div style=\"...\">...</div> layout wireframe")
                        if image_embed_count < 1:
                            error(rel, "page document must embed at least 1 reference screenshot (![[screenshots/<file>.jpg]] or .png)")
                    if image_embed_count > 3:
                        node_id = rel.with_suffix("").as_posix()
                        warn(
                            rel,
                            f"embeds {image_embed_count} reference screenshots (recommended <= 3); consider splitting subviews or panels into {node_id}/ or features/ and deleting unused screenshot copies",
                        )
                elif is_feature_doc and status_val != "stub":
                    if "UI Layout" in h2_seen and not ui_has_bare_div:
                        error(rel, "`## UI Layout` section is missing a bare <div style=\"...\">...</div> layout wireframe")
                    if image_embed_count > 3:
                        warn(
                            rel,
                            f"embeds {image_embed_count} reference screenshots (recommended <= 3); consider splitting or trimming screenshots and deleting unused copies",
                        )

        # 4. Orphan screenshot, orphan page, dead-end page, and orphan feature warnings
        for img_rel in sorted(existing_images - referenced_images):
            warn(
                img_rel,
                "unreferenced orphan screenshot (projects/.../screenshots/ holds reference copies only; originals remain in runs/<run_id>/shots/; delete or reference it)",
            )

        for rel, _, _, _, route_val, status_val in doc_meta:
            if rel.parts[0] == "pages":
                if rel not in linked_page_targets:
                    warn(
                        rel,
                        "orphan page: not linked from index.md or any page `## Navigation` section (add an entry link or remove if obsolete)",
                    )
                node_id = rel.with_suffix("").as_posix()
                parent_id = derive_parent_id(node_id)
                has_nav_out = bool(out_nav_pages.get(rel))
                has_back_edge = page_has_back.get(rel, False)
                has_lateral_edge = False
                if route_val in ("branch", "layout"):
                    cur_id = node_id
                    while True:
                        anc_parent = derive_parent_id(cur_id)
                        if anc_parent is None or page_routes.get(anc_parent) != "layout":
                            break
                        if any(
                            page_routes.get(c) in ("branch", "layout")
                            and c != cur_id
                            and c != node_id
                            for c in direct_children.get(anc_parent, [])
                        ):
                            has_lateral_edge = True
                            break
                        cur_id = anc_parent
                exempt_dead_end = (
                    status_val == "stub"
                    or route_val == "external"
                    or (route_val == "modal" and parent_id is None)
                )
                if not exempt_dead_end and not (has_nav_out or has_back_edge or has_lateral_edge):
                    warn(
                        rel,
                        "dead-end page: no `## Navigation` outgoing edges, parent back_action, or sibling layout lateral edge (mark status: stub if exploring, or route: modal / route: external if applicable)",
                    )
            elif rel.parts[0] == "features" and rel not in linked_feature_targets:
                warn(
                    rel,
                    "orphan feature: not linked from any page body (mount one-way from its host page or remove if obsolete)",
                )

    if cred_values:
        for rel, _, lines, _ in parsed_files:
            for cred_lineno, cred_msg in find_credential_value_warnings(lines, cred_values):
                warn(f"{rel}:{cred_lineno}", cred_msg)

    if is_app_project and project.parent.name == "projects":
        projects_dir_unexpected: list[tuple[str, str]] = []
        try:
            container_entries = sorted(project.parent.iterdir(), key=lambda p: p.name)
        except OSError:
            container_entries = []
        for entry in container_entries:
            if entry.name.startswith(".") or entry.is_symlink() or entry.is_dir():
                continue
            projects_dir_unexpected.append(
                (
                    f"projects/{_nfc(entry.name)}",
                    "unexpected file directly under projects/ (suspected misplaced artifact; inspect and archive in the proper location or remove)",
                )
            )
        _emit_capped_unexpected(projects_dir_unexpected, "projects/", "unexpected files in projects/", warn)
        _scan_unexpected_workspace_root(project.parent.parent, credentials_path, warn)

    if run_dir is not None:
        run_files, run_headers = _scan_run_result_md(run_dir, cred_values, error, warn)
        files += run_files
        headers += run_headers

    print(f"Scanned {files} markdown files ({headers} with YAML frontmatter): {errors} errors, {warnings} warnings.")
    return int(errors > 0)


def validate_run_only(
    run_dir: Path,
    credentials_path: Path | None = None,
) -> int:
    errors = warnings = 0

    def error(location, message):
        nonlocal errors
        errors += 1
        print(f"Error {location}: {message}", file=sys.stderr)

    def warn(location, message):
        nonlocal warnings
        warnings += 1
        print(f"Warning {location}: {message}")

    resolved_run = run_dir.resolve()
    cred_values: list[str] = []
    if resolved_run.is_dir():
        cred_path, cred_warn = resolve_credentials_path(resolved_run, credentials_path)
        if cred_warn:
            warn(credentials_path, cred_warn)
        elif cred_path is not None:
            cred_values = parse_credentials_values(cred_path)

    files, headers = _scan_run_result_md(run_dir, cred_values, error, warn)
    if resolved_run.is_dir() and resolved_run.parent.name == "runs":
        _scan_unexpected_workspace_root(resolved_run.parent.parent, credentials_path, warn)
    print(f"Scanned {files} markdown files ({headers} with YAML frontmatter): {errors} errors, {warnings} warnings.")
    return int(errors > 0)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("project", nargs="?", type=Path, help="Default validation mode: project root directory (e.g. projects/<project>-<platform>)")
    parser.add_argument(
        "--credentials",
        type=Path,
        default=None,
        help="Explicit path to workspace credentials.yaml; auto-detected from workspace root by default",
    )
    parser.add_argument(
        "--run",
        type=Path,
        default=None,
        help="Optional run directory (e.g. runs/<run_id>) to validate result.md YAML contract, relative links, and credential leaks",
    )
    parser.add_argument("--init", type=Path, metavar="PROJECT", help="Initialize a new project directory and write default .obsidian/graph.json")
    parser.add_argument("--name", default="", help="With --init: application display name")
    parser.add_argument("--app-id", default="", help="With --init: application identifier")
    parser.add_argument(
        "--move",
        nargs=3,
        metavar=("OLD_REL", "NEW_REL", "PROJECT"),
        help="Atomically move/rename a page (including its sibling subtree) or feature doc and rewrite all Wikilinks outside code blocks",
    )
    args = parser.parse_args()

    if args.init is not None:
        return init_project(args.init, args.name, args.app_id)

    if args.move is not None:
        old_rel, new_rel, proj = args.move
        return move_entry(old_rel, new_rel, Path(proj))

    if args.project is None and args.run is not None:
        return validate_run_only(args.run, args.credentials)

    if args.project is None or not args.project.is_dir():
        parser.error("an existing project directory is required (or use --init / --move / --run)")

    return validate_project(args.project, args.credentials, args.run)


if __name__ == "__main__":
    sys.exit(main())
