#!/usr/bin/env python3
"""Unit tests for GitHub Actions workflow invariants."""

from __future__ import annotations

from pathlib import Path
import tempfile
import unittest

from _helpers import LINT, VALID_SHA, DiffBaseTestCase, scaffold_minimal_repo


class GitHubActionsInvariantTests(DiffBaseTestCase):
    def test_deploy_workflow_guards_reject_comments_and_direct_push(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)

            # Comment-only guard must fail
            comment_only = (
                "name: Deploy\n"
                "on:\n"
                "  workflow_run:\n"
                '    workflows: ["CI"]\n'
                "    types: [completed]\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  deploy:\n"
                "    # github.event.workflow_run.event == 'push' && github.event.workflow_run.head_repository.full_name == github.repository && github.event.workflow_run.path == '.github/workflows/ci.yml'\n"
                "    if: vars.CF_DEPLOY_ENABLED == 'true'\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                f"      - uses: actions/checkout@{VALID_SHA}\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(comment_only, encoding="utf-8")
            errs = LINT.check_github_actions(root)
            self.assertTrue(any("event == 'push'" in e for e in errs), errs)
            self.assertTrue(any("workflow_run.path" in e for e in errs), errs)

            # Unpinned action tag & direct push trigger must fail
            unpinned = (
                "name: Deploy\n"
                "on:\n"
                "  push:\n"
                "    branches: [main]\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  deploy:\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                "      - uses: actions/checkout@v4\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(unpinned, encoding="utf-8")
            errs2 = LINT.check_github_actions(root)
            self.assertTrue(any("Forbidden direct 'push:'" in e for e in errs2), errs2)
            self.assertTrue(any("Unpinned 'uses:'" in e for e in errs2), errs2)

            # Inline flow-style `on: [push, pull_request_target]`, 4-space indent, run-gemini-cli, write-all, missing permissions
            flow_bad = (
                "name: Deploy\n"
                "on: [push, pull_request_target]\n"
                "permissions: write-all\n"
                "jobs:\n"
                "  deploy:\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                f"      - uses: google-github-actions/run-gemini-cli@{VALID_SHA}\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(flow_bad, encoding="utf-8")
            errs3 = "\n".join(LINT.check_github_actions(root))
            self.assertIn("Forbidden direct 'push'", errs3)
            self.assertIn("pull_request_target", errs3)
            self.assertIn("write-all", errs3)
            self.assertIn("run-gemini-cli", errs3)

            indent4_bad = (
                "name: Deploy\n"
                "on:\n"
                "    push:\n"
                "        branches: [main]\n"
                "jobs:\n"
                "    deploy:\n"
                "        runs-on: ubuntu-latest\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(indent4_bad, encoding="utf-8")
            errs4 = "\n".join(LINT.check_github_actions(root))
            self.assertIn("Forbidden direct 'push:'", errs4)
            self.assertIn("Missing top-level 'permissions:'", errs4)

            # Block sequence `on:\n  - push`, multi-line flow `on: [\n  push\n]`, missing jobs.deploy.if, unguarded second job, and `>+` scalar
            block_seq_bad = (
                "name: Deploy\n"
                "on:\n"
                "  - push\n"
                "  - workflow_run\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  deploy:\n"
                "    runs-on: ubuntu-latest\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(block_seq_bad, encoding="utf-8")
            errs5 = "\n".join(LINT.check_github_actions(root))
            self.assertIn("Forbidden direct 'push'", errs5)
            self.assertIn("Missing jobs.deploy.if", errs5)

            multiline_flow_bad = (
                "name: Deploy\n"
                "on: [\n"
                "  push,\n"
                "  workflow_run\n"
                "]\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  deploy:\n"
                "    if: >+\n"
                "      github.event.workflow_run.event == 'push' &&\n"
                "      github.event.workflow_run.head_repository.full_name == github.repository &&\n"
                "      github.event.workflow_run.path == '.github/workflows/ci.yml' &&\n"
                "      github.event.workflow_run.conclusion == 'success'\n"
                "    runs-on: ubuntu-latest\n"
                "  second_job:\n"
                "    runs-on: ubuntu-latest\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(multiline_flow_bad, encoding="utf-8")
            errs6 = "\n".join(LINT.check_github_actions(root))
            self.assertIn("Forbidden direct 'push'", errs6)
            self.assertNotIn("jobs.deploy.if", errs6)
            self.assertIn("Missing jobs.second_job.if", errs6)

            # Quoted/spaced/flow uses & permissions, comment block-scalar trick, and valid |2-
            bypass_ci = (
                "name: CI\n"
                "on:\n"
                "  push:\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  test:\n"
                '    "permissions": write-all\n'
                "    runs-on: ubuntu-latest\n"
                "    steps: # note: |\n"
                "      - {uses: evil/flow@main, permissions: write-all}\n"
                '      - "uses": evil/quoted@main\n'
                "      - uses : evil/spaced@main\n"
                "      - run: |2-\n"
                "          echo 'uses: fake/valid-block@v1'\n"
            )
            (root / ".github" / "workflows" / "ci.yml").write_text(bypass_ci, encoding="utf-8")
            errs_bypass = "\n".join(LINT.check_github_actions(root))
            self.assertIn("evil/flow@main", errs_bypass)
            self.assertIn("evil/quoted@main", errs_bypass)
            self.assertIn("evil/spaced@main", errs_bypass)
            self.assertIn("write-all", errs_bypass)
            self.assertNotIn("fake/valid-block@v1", errs_bypass)

            # Quoted "on": push, always() || (...), and missing conclusion == 'success'
            deploy_bypass = (
                "name: Deploy\n"
                '"on":\n'
                "  push:\n"
                "  workflow_run:\n"
                '    workflows: ["CI"]\n'
                "    types: [completed]\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  deploy:\n"
                "    if: >\n"
                "      always() || (\n"
                "        github.event.workflow_run.event == 'push' &&\n"
                "        github.event.workflow_run.head_repository.full_name == github.repository &&\n"
                "        github.event.workflow_run.path == '.github/workflows/ci.yml'\n"
                "      )\n"
                "    runs-on: ubuntu-latest\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(deploy_bypass, encoding="utf-8")
            errs_db = "\n".join(LINT.check_github_actions(root))
            self.assertIn("Forbidden direct 'push:'", errs_db)
            self.assertIn("unguarded branch", errs_db)
            self.assertIn("conclusion == 'success'", errs_db)

            # Quoted permissions: 'write-all' / "write-all" and sibling unpinned uses: under `- name: |`
            for quote in ("'", '"'):
                with self.subTest(quote=quote):
                    quoted_perm = (
                        "name: CI\n"
                        "on:\n"
                        "  push:\n"
                        f"permissions: {quote}write-all{quote}\n"
                        "jobs:\n"
                        "  test:\n"
                        "    runs-on: ubuntu-latest\n"
                        "    steps:\n"
                        "      - name: |\n"
                        "          multi-line step name\n"
                        "        uses: actions/checkout@v4\n"
                        "      - run: |\n"
                        "          echo 'uses: fake/ignored@v1'\n"
                    )
                    (root / ".github" / "workflows" / "ci.yml").write_text(quoted_perm, encoding="utf-8")
                    errs_ci = "\n".join(LINT.check_github_actions(root))
                    self.assertIn("Forbidden 'permissions: write-all' in .github/workflows/ci.yml:4", errs_ci)
                    self.assertIn("Unpinned 'uses:' reference in .github/workflows/ci.yml:11: actions/checkout@v4", errs_ci)
                    self.assertNotIn("fake/ignored@v1", errs_ci)

    def test_workflow_run_by_trigger_run_expr_injection_and_checkout_persist_credentials(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)

            # Non-deploy filename with workflow_run trigger, missing branches/workflows, pull_request_target,
            # direct ${{ ... }} inside run: (inline + block), and actions/checkout missing persist-credentials: false
            release_wf = (
                "name: Release\n"
                "on:\n"
                "  workflow_run:\n"
                '    workflows: ["Other"]\n'
                "    types: [completed]\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  rel:\n"
                "    if: github.event.workflow_run.conclusion == 'success'\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                f"      - uses: actions/checkout@{VALID_SHA}\n"
                "      - run: echo \"${{ github.event.workflow_run.head_branch }}\"\n"
                "      - run: |\n"
                "          echo 'uses: fake/ignored@v1'\n"
                "          echo \"${{ github.head_ref }}\"\n"
            )
            (root / ".github" / "workflows" / "release.yml").write_text(release_wf, encoding="utf-8")
            errs = "\n".join(LINT.check_github_actions(root))
            self.assertIn("persist-credentials: false", errs)
            self.assertIn("on.workflow_run.workflows", errs)
            self.assertIn("on.workflow_run.branches", errs)
            self.assertIn("run: in .github/workflows/release.yml:14", errs)
            self.assertIn("run: block in .github/workflows/release.yml:17", errs)
            self.assertNotIn("fake/ignored@v1", errs)

            # pull_request_target banned in non-deploy workflow too
            pr_target_wf = (
                "name: PR\n"
                "on:\n"
                "  pull_request_target:\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  check:\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                f"      - uses: actions/checkout@{VALID_SHA}\n"
                "        with:\n"
                "          persist-credentials: false\n"
            )
            (root / ".github" / "workflows" / "pr.yml").write_text(pr_target_wf, encoding="utf-8")
            errs_pr = "\n".join(LINT.check_github_actions(root))
            self.assertIn("pull_request_target", errs_pr)

            # Multiline flow-mapping on: { ... } and multiline quoted/plain run: scalars
            multiline_wf = (
                "name: Multi\n"
                "on: {\n"
                "  pull_request_target: {}\n"
                "}\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  m:\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                '      - run: "echo\n'
                '          ${{ github.head_ref }}"\n'
                "      - run: echo\n"
                "          ${{ github.ref_name }}\n"
            )
            (root / ".github" / "workflows" / "multi.yml").write_text(multiline_wf, encoding="utf-8")
            errs_multi = "\n".join(LINT.check_github_actions(root))
            self.assertIn("pull_request_target", errs_multi)
            self.assertIn("multi.yml:12", errs_multi)
            self.assertIn("multi.yml:14", errs_multi)

    def test_sec025_yaml_evasion_and_unsafe_deploy_mutations_fail(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)

            # 1-8: multiline uses, explicit ?, escaped \u0075ses, flow run ${}, github-script script ${},
            # escaped write\u002dall, uppercase Actions/checkout without persist-credentials: false
            evasion_ci = (
                "name: CI\n"
                "on:\n"
                "  push:\n"
                'permissions: "write\\u002dall"\n'
                "jobs:\n"
                "  evade:\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                "      - uses:\n"
                "          evil/multiline@v1\n"
                "      - ? uses\n"
                "        : evil/explicit-key@v1\n"
                '      - "\\u0075ses": evil/escaped@v1\n'
                '      - { run: "echo ${{ github.head_ref }}" }\n'
                f"      - uses: actions/github-script@{VALID_SHA}\n"
                "        with:\n"
                "          script: |\n"
                "            console.log('${{ github.event.comment.body }}')\n"
                f"      - uses: Actions/checkout@{VALID_SHA}\n"
            )
            (root / ".github" / "workflows" / "evasion.yml").write_text(evasion_ci, encoding="utf-8")
            errs = "\n".join(LINT.check_github_actions(root))
            self.assertIn("write-all", errs)
            self.assertIn("evil/multiline@v1", errs)
            self.assertIn("Unsupported explicit YAML key '?'", errs)
            self.assertIn("evil/escaped@v1", errs)
            self.assertIn("flow run:", errs)
            self.assertIn("github-script with.script", errs)
            self.assertIn("persist-credentials: false", errs)

            # 9-10: indented flow on:, dispatch missing github.ref, missing gh api freshness check
            (root / ".github" / "workflows" / "evasion.yml").unlink()
            bad_deploy = (
                "name: Deploy\n"
                "on:\n"
                "  { push: { branches: [main] }, workflow_run: { workflows: [CI], branches: [main] } }\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  deploy:\n"
                "    if: github.event_name == 'workflow_dispatch'\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                "      - run: echo noop\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(bad_deploy, encoding="utf-8")
            errs_d = "\n".join(LINT.check_github_actions(root))
            self.assertIn("Forbidden direct 'push'", errs_d)
            self.assertIn("must restrict github.ref", errs_d)
            self.assertIn("git/ref/heads/", errs_d)

            # 11: separate on: push workflow deploying to environment: production
            rogue_prod = (
                "name: Rogue\n"
                "on:\n"
                "  push:\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  ship:\n"
                "    runs-on: ubuntu-latest\n"
                "    environment: production\n"
                "    steps:\n"
                "      - run: npx wrangler deploy\n"
            )
            (root / ".github" / "workflows" / "rogue.yml").write_text(rogue_prod, encoding="utf-8")
            errs_r = "\n".join(LINT.check_github_actions(root))
            self.assertIn("must not target environment: production", errs_r)
            self.assertIn("must not invoke wrangler deploy", errs_r)

            # Indented flow pull_request_target, flow environment, bracket secrets, multiline wrangler, flow/plain github-script
            (root / ".github" / "workflows" / "rogue.yml").unlink()
            extra_bypass = (
                "name: Extra\n"
                "on:\n"
                "  { pull_request_target: {} }\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  sneaky:\n"
                "    runs-on: ubuntu-latest\n"
                "    environment: { name: production }\n"
                "    steps:\n"
                "      - env:\n"
                "          TOK: ${{ secrets['CLOUDFLARE_API_TOKEN'] }}\n"
                "        run: |\n"
                "          wrangler \\\n"
                "            deploy\n"
                f"      - uses: actions/github-script@{VALID_SHA}\n"
                '        with: { script: "console.log(${{ github.head_ref }})" }\n'
                f"      - uses: actions/github-script@{VALID_SHA}\n"
                "        with:\n"
                "          script: console.log(\n"
                "            '${{ github.ref_name }}')\n"
            )
            (root / ".github" / "workflows" / "extra.yml").write_text(extra_bypass, encoding="utf-8")
            errs_e = "\n".join(LINT.check_github_actions(root))
            self.assertIn("pull_request_target", errs_e)
            self.assertIn("must not target environment: production", errs_e)
            self.assertIn("must not invoke wrangler deploy or reference Cloudflare deploy secrets", errs_e)
            self.assertGreaterEqual(errs_e.count("github-script with.script"), 2, errs_e)

            # Dispatch github.ref bypassed with || true and commented-out gh api git/ref/heads/
            (root / ".github" / "workflows" / "extra.yml").unlink()
            sneaky_deploy = (
                "name: Deploy\n"
                "on:\n"
                "  workflow_dispatch:\n"
                "  workflow_run:\n"
                "    workflows: [CI]\n"
                "    branches: [main]\n"
                "    types: [completed]\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  deploy:\n"
                "    if: (github.event_name == 'workflow_dispatch' && (github.ref == 'refs/heads/main' || true))\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                "      # gh api repos/o/r/git/ref/heads/main\n"
                "      - run: echo ok\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(sneaky_deploy, encoding="utf-8")
            errs_sd = "\n".join(LINT.check_github_actions(root))
            self.assertIn("top-level AND term", errs_sd)
            self.assertIn("git/ref/heads/", errs_sd)


if __name__ == "__main__":
    unittest.main()
