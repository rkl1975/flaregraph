"""Documentation, MCP tool parity, and package.json script reference checks."""

from __future__ import annotations

import json
from pathlib import Path
import re

from .common import iter_dir_files


INLINE_NPM_RUN_RE = re.compile(r"`npm\s+run\s+([A-Za-z0-9:._-]+)(?:\s[^`]*)?`")
FENCED_NPM_RUN_RE = re.compile(r"^\s*(?:\$\s*)?npm\s+run\s+([A-Za-z0-9:._-]+)\b")
FENCE_OPEN_RE = re.compile(r"^\s*(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)")


def check_doc_and_mcp_parity(root: Path) -> list[str]:
    errors: list[str] = []

    # 1. Every migrations/*.sql appears in docs/architecture-and-design.md
    arch_path = root / "docs" / "architecture-and-design.md"
    migrations_dir = root / "migrations"
    if arch_path.is_file() and migrations_dir.is_dir():
        arch_text = arch_path.read_text(encoding="utf-8", errors="ignore")
        for sql_file in sorted(migrations_dir.glob("*.sql")):
            if sql_file.name not in arch_text:
                errors.append(
                    f"[doc-parity] Migration {sql_file.name} is not referenced in docs/architecture-and-design.md"
                )

    # 2. Every GRAPHITI_MCP_TOOL_NAMES entry has literal server.registerTool(...) and appears in api-and-mcp.md
    tools_path = root / "src" / "mcp" / "tools.ts"
    api_doc_path = root / "docs" / "reference" / "api-and-mcp.md"
    if tools_path.is_file():
        tools_text = tools_path.read_text(encoding="utf-8", errors="ignore")
        m_arr = re.search(
            r"export\s+const\s+GRAPHITI_MCP_TOOL_NAMES\s*=\s*\[(.*?)\]\s*as\s+const",
            tools_text,
            re.DOTALL,
        )
        if m_arr:
            tool_names = re.findall(r"""['"]([a-z0-9_]+)['"]""", m_arr.group(1))
            api_text = api_doc_path.read_text(encoding="utf-8", errors="ignore") if api_doc_path.is_file() else ""
            for tool in tool_names:
                if not re.search(rf"""server\.registerTool\s*\(\s*['"]{re.escape(tool)}['"]""", tools_text):
                    errors.append(
                        f"[mcp-parity] Tool '{tool}' in GRAPHITI_MCP_TOOL_NAMES has no literal server.registerTool('{tool}', ...) call in src/mcp/tools.ts"
                    )
                if api_doc_path.is_file() and tool not in api_text:
                    errors.append(
                        f"[mcp-parity] Tool '{tool}' in GRAPHITI_MCP_TOOL_NAMES is missing from docs/reference/api-and-mcp.md"
                    )

    # 3. No legacy `graphiti-cf` in docs/ outside docs/adr/** unless line has `<!-- legacy-name-ok -->`
    docs_dir = root / "docs"
    if docs_dir.is_dir():
        for doc_file in iter_dir_files(docs_dir):
            rel = doc_file.relative_to(root).as_posix()
            if rel.startswith("docs/adr/"):
                continue
            for lineno, line in enumerate(
                doc_file.read_text(encoding="utf-8", errors="ignore").splitlines(), start=1
            ):
                if "graphiti-cf" in line.lower() and "<!-- legacy-name-ok -->" not in line:
                    errors.append(
                        f"[doc-parity] Legacy 'graphiti-cf' reference in {rel}:{lineno} "
                        "(use 'flaregraph' or mark line with <!-- legacy-name-ok -->)"
                    )

    # 4. Backticked and fenced-bash `npm run <script>` references match package.json scripts
    pkg_path = root / "package.json"
    if pkg_path.is_file():
        try:
            pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
            valid_scripts = set((pkg.get("scripts") or {}).keys()) if isinstance(pkg.get("scripts"), dict) else set()
        except Exception as exc:
            errors.append(f"[doc-npm-scripts] Failed to parse package.json: {exc}")
            valid_scripts = set()

        if valid_scripts:
            doc_targets: list[Path] = []
            for top_doc in ("AGENTS.md", "README.md", "CONTRIBUTING.md"):
                p = root / top_doc
                if p.is_file():
                    doc_targets.append(p)
            if docs_dir.is_dir():
                for p in sorted(docs_dir.rglob("*.md")):
                    rel = p.relative_to(root).as_posix()
                    if not rel.startswith("docs/adr/"):
                        doc_targets.append(p)

            for doc_file in doc_targets:
                rel = doc_file.relative_to(root).as_posix()
                in_shell_fence = False
                fence_char = ""
                fence_len = 0
                for lineno, line in enumerate(
                    doc_file.read_text(encoding="utf-8", errors="ignore").splitlines(), start=1
                ):
                    if in_shell_fence:
                        stripped = line.lstrip()
                        if stripped.startswith(fence_char * fence_len) and stripped.strip(fence_char).strip() == "":
                            in_shell_fence = False
                            continue
                        m_f = FENCED_NPM_RUN_RE.match(line)
                        if m_f:
                            script_name = m_f.group(1)
                            if script_name not in valid_scripts:
                                errors.append(
                                    f"[doc-npm-scripts] Unknown 'npm run {script_name}' in {rel}:{lineno} "
                                    "(not defined in package.json scripts)"
                                )
                        continue

                    m_open = FENCE_OPEN_RE.match(line)
                    if m_open:
                        lang = m_open.group(2).lower()
                        if lang in {"bash", "sh", "shell"}:
                            in_shell_fence = True
                            fence_char = m_open.group(1)[0]
                            fence_len = len(m_open.group(1))
                        continue

                    for m_in in INLINE_NPM_RUN_RE.finditer(line):
                        script_name = m_in.group(1)
                        if script_name not in valid_scripts:
                            errors.append(
                                f"[doc-npm-scripts] Unknown 'npm run {script_name}' in {rel}:{lineno} "
                                "(not defined in package.json scripts)"
                            )

    return errors
