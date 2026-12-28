#!/usr/bin/env python3
"""Offline tests ensuring scripts/bootstrap-worktree.sh mirrors CI npm lifecycle-script gating (SEC-017)."""

from __future__ import annotations

import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import unittest

from _helpers import REPO_ROOT, commit_all, init_git_repo


BOOTSTRAP_SCRIPT = REPO_ROOT / "scripts" / "bootstrap-worktree.sh"
CI_WORKFLOW = REPO_ROOT / ".github" / "workflows" / "ci.yml"


def _write_executable(path: Path, content: str) -> None:
    path.write_text(content, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


def _make_fake_bin(root: Path, npm_log: Path, *, darwin: bool) -> Path:
    fake_bin = root / "bin"
    fake_bin.mkdir()
    _write_executable(
        fake_bin / "npm",
        "#!/usr/bin/env bash\n"
        f"echo \"$*\" >> '{npm_log}'\n"
        "if [[ \"$1\" == ci ]]; then mkdir -p node_modules; fi\n",
    )
    if darwin:
        _write_executable(fake_bin / "uname", "#!/usr/bin/env bash\necho Darwin\n")
        # Emulate APFS `cp -c` by stripping the clone flag.
        real_cp = shutil.which("cp") or "/bin/cp"
        _write_executable(
            fake_bin / "cp",
            f"#!/usr/bin/env bash\nshift\nexec '{real_cp}' -R \"$@\"\n",
        )
    return fake_bin


def _run_bootstrap(cwd: Path, fake_bin: Path) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env["PATH"] = f"{fake_bin}:{env.get('PATH', '')}"
    return subprocess.run(
        ["bash", str(BOOTSTRAP_SCRIPT)],
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


class BootstrapWorktreeTests(unittest.TestCase):
    def test_rebuild_package_list_matches_ci(self) -> None:
        ci_text = CI_WORKFLOW.read_text(encoding="utf-8")
        ci_rebuild = re.search(r"npm rebuild ([a-z0-9@/ -]+)\n", ci_text)
        self.assertIsNotNone(ci_rebuild)
        script_text = BOOTSTRAP_SCRIPT.read_text(encoding="utf-8")
        audited = re.search(r"AUDITED_NATIVE_PACKAGES=\(([^)]*)\)", script_text)
        self.assertIsNotNone(audited)
        assert ci_rebuild is not None and audited is not None
        self.assertEqual(audited.group(1).split(), ci_rebuild.group(1).split())
        for line in script_text.splitlines():
            if re.match(r"^\s*npm ci\b", line):
                self.assertIn("--ignore-scripts", line)

    def test_fresh_install_disables_lifecycle_scripts_then_rebuilds_audited_packages(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            repo = root / "repo"
            repo.mkdir()
            init_git_repo(repo)
            (repo / "package-lock.json").write_text("{}\n", encoding="utf-8")
            commit_all(repo)
            npm_log = root / "npm.log"
            fake_bin = _make_fake_bin(root, npm_log, darwin=False)

            res = _run_bootstrap(repo, fake_bin)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(
                npm_log.read_text(encoding="utf-8").splitlines(),
                ["ci --ignore-scripts --prefer-offline", "rebuild esbuild workerd"],
            )

    def test_cow_clone_path_rebuilds_audited_native_packages(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            primary = root / "primary"
            primary.mkdir()
            init_git_repo(primary)
            (primary / "package-lock.json").write_text("{}\n", encoding="utf-8")
            commit_all(primary)
            (primary / "node_modules" / "esbuild").mkdir(parents=True)
            worktree = root / "wt"
            subprocess.run(
                ["git", "-C", str(primary), "worktree", "add", "-q", str(worktree)],
                check=True,
                capture_output=True,
            )
            npm_log = root / "npm.log"
            fake_bin = _make_fake_bin(root, npm_log, darwin=True)

            res = _run_bootstrap(worktree, fake_bin)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertIn("copy-on-write clone", res.stdout)
            self.assertTrue((worktree / "node_modules" / "esbuild").is_dir())
            self.assertEqual(
                npm_log.read_text(encoding="utf-8").splitlines(), ["rebuild esbuild workerd"]
            )


if __name__ == "__main__":
    unittest.main()
