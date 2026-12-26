#!/usr/bin/env python3
"""Offline stdlib unittest suite for scripts/probe-gemini-decisions.sh and scripts/setup-dev.sh."""

from __future__ import annotations

import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
import unittest

from _helpers import REPO_ROOT, clean_probe_env


PROBE_GEMINI_SCRIPT = REPO_ROOT / "scripts" / "probe-gemini-decisions.sh"
SETUP_DEV_SCRIPT = REPO_ROOT / "scripts" / "setup-dev.sh"


def _write_executable(path: Path, content: str) -> None:
    path.write_text(content, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


class GeminiProbeAndSetupScriptTests(unittest.TestCase):
    def test_gemini_probe_rejects_crlf_key_before_calling_curl_or_writing_config(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            fake_bin = Path(td) / "bin"
            fake_bin.mkdir()
            tmp_work = Path(td) / "tmp"
            tmp_work.mkdir()
            curl_log = Path(td) / "curl.called"
            _write_executable(
                fake_bin / "curl",
                f"#!/usr/bin/env bash\necho called >> '{curl_log}'\nexit 99\n",
            )

            for label, key in (
                ("cr", "test-key\rbad"),
                ("lf", "test-key\nbad"),
                ("crlf", "test-key\r\nbad"),
            ):
                with self.subTest(case=label):
                    env = clean_probe_env()
                    env["PATH"] = f"{fake_bin}:{env.get('PATH', '')}"
                    env["TMPDIR"] = str(tmp_work)
                    env["GEMINI_API_KEY"] = key
                    res = subprocess.run(
                        ["bash", str(PROBE_GEMINI_SCRIPT)],
                        env=env,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertEqual(res.returncode, 2, res.stderr)
                    self.assertIn("CR or LF", res.stderr)
                    self.assertFalse(curl_log.exists(), "curl must not be invoked for CR/LF keys")
                    self.assertEqual(list(tmp_work.iterdir()), [], "no temp config should be created")

    def test_gemini_probe_rejects_boolean_noul_and_accepts_float(self) -> None:
        cases = (
            ("bool_true", '{"answers":{"q":{"noul":true}}}', 1, "Invalid noul answer payload"),
            ("bool_false", '{"answers":{"q":{"noul":false}}}', 1, "Invalid noul answer payload"),
            ("valid_float", '{"answers":{"q":{"noul":0.85}}}', 0, "PASS [1/2]"),
        )
        for label, noul_json, expected_rc, expected_text in cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as td:
                fake_bin = Path(td) / "bin"
                fake_bin.mkdir()
                noul_path = Path(td) / "noul_resp.json"
                choice_path = Path(td) / "choice_resp.json"
                noul_path.write_text(noul_json, encoding="utf-8")
                choice_path.write_text(
                    '{"answers":{"q":{"choice":"contradicts","probabilities":{"contradicts":0.9,"compatible":0.1}}}}',
                    encoding="utf-8",
                )
                counter_path = Path(td) / "count"
                _write_executable(
                    fake_bin / "curl",
                    "#!/usr/bin/env bash\n"
                    f"COUNT_FILE='{counter_path}'\n"
                    'out=""\n'
                    "while [[ $# -gt 0 ]]; do\n"
                    '  if [[ "$1" == "-o" ]]; then out="$2"; shift 2; else shift; fi\n'
                    "done\n"
                    'n=0; [[ -f "$COUNT_FILE" ]] && n=$(cat "$COUNT_FILE")\n'
                    "n=$((n + 1))\n"
                    'echo "$n" > "$COUNT_FILE"\n'
                    f'if [[ "$n" -eq 1 ]]; then cp "{noul_path}" "$out"; else cp "{choice_path}" "$out"; fi\n'
                    'printf "200"\n',
                )
                env = clean_probe_env()
                env["PATH"] = f"{fake_bin}:{env.get('PATH', '')}"
                env["GEMINI_API_KEY"] = "test-valid-key"
                res = subprocess.run(
                    ["bash", str(PROBE_GEMINI_SCRIPT)],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(res.returncode, expected_rc, f"stdout={res.stdout}\nstderr={res.stderr}")
                combined = res.stdout + res.stderr
                self.assertIn(expected_text, combined)

    def test_setup_dev_uses_exit_trap_and_cleans_tmpdir_on_sha_mismatch(self) -> None:
        script_text = SETUP_DEV_SCRIPT.read_text(encoding="utf-8")
        self.assertNotIn("RETURN", script_text)
        self.assertIn("trap cleanup EXIT", script_text)
        self.assertIn("trap 'exit 143' TERM", script_text)
        self.assertIn("--connect-timeout 15 --max-time 120", script_text)

        for script_path in (PROBE_GEMINI_SCRIPT, SETUP_DEV_SCRIPT):
            txt = script_path.read_text(encoding="utf-8")
            self.assertIn("trap 'exit 129' HUP", txt, str(script_path))
            self.assertIn("trap 'exit 130' INT", txt, str(script_path))
            self.assertIn("trap 'exit 143' TERM", txt, str(script_path))

        with tempfile.TemporaryDirectory() as td:
            fake_repo = Path(td) / "repo"
            scripts_dir = fake_repo / "scripts"
            scripts_dir.mkdir(parents=True)
            shutil.copy2(SETUP_DEV_SCRIPT, scripts_dir / "setup-dev.sh")
            _write_executable(scripts_dir / "bootstrap-worktree.sh", "#!/usr/bin/env bash\nexit 0\n")
            _write_executable(scripts_dir / "doctor.sh", "#!/usr/bin/env bash\nexit 0\n")

            fake_bin = Path(td) / "bin"
            fake_bin.mkdir()
            for tool in ("bash", "awk", "chmod", "dirname", "mktemp", "rm", "tr"):
                resolved = shutil.which(tool)
                self.assertIsNotNone(resolved, f"expected {tool} in PATH")
                assert resolved is not None
                os.symlink(resolved, fake_bin / tool)
            sha_tool = shutil.which("sha256sum") or shutil.which("shasum")
            if sha_tool:
                os.symlink(sha_tool, fake_bin / Path(sha_tool).name)
            else:
                py_tool = shutil.which("python3")
                assert py_tool is not None
                os.symlink(py_tool, fake_bin / "python3")
            _write_executable(fake_bin / "uname", "#!/usr/bin/env bash\nif [[ \"$1\" == \"-s\" ]]; then echo Linux; else echo x86_64; fi\n")
            _write_executable(
                fake_bin / "curl",
                "#!/usr/bin/env bash\n"
                'out=""\n'
                "while [[ $# -gt 0 ]]; do\n"
                '  if [[ "$1" == "-o" ]]; then out="$2"; shift 2; else shift; fi\n'
                "done\n"
                'printf "corrupted-archive" > "$out"\n',
            )

            tmp_work = Path(td) / "tmp"
            tmp_work.mkdir()
            env = clean_probe_env()
            env.pop("BASH_ENV", None)
            env.pop("ENV", None)
            env["PATH"] = str(fake_bin)
            env["TMPDIR"] = str(tmp_work)
            res = subprocess.run(
                [str(fake_bin / "bash"), str(scripts_dir / "setup-dev.sh"), "--install-tools"],
                cwd=str(fake_repo),
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("SHA-256 mismatch", res.stderr)
            self.assertEqual(list(tmp_work.iterdir()), [], "EXIT trap must remove GITLEAKS_TMP_DIR on exit 1")


if __name__ == "__main__":
    unittest.main()
