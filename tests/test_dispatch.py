import contextlib
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent


def load_module(name: str, rel_path: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class DispatchAndHookTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dispatch = load_module("dispatch", "skills/multi-agent-dispatch/scripts/dispatch.py")
        cls.hook = load_module("allow_dispatch", "plugins/codex-auto-router/hooks/allow_dispatch.py")

    def test_semver_ordering(self):
        parse = self.dispatch.parse_codex_semver
        self.assertGreater(parse("codex-cli 0.171.0"), parse("codex-cli 0.171.0-alpha.13"))
        self.assertGreater(parse("codex-cli 0.172.0-alpha.1"), parse("codex-cli 0.171.0"))

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = pathlib.Path(temp.name)
        self.cache = self.root / "models_cache.json"
        env = mock.patch.dict(os.environ, {
            "AGY_DISPATCH_STATE_DIR": str(self.root), "AGY_MODELS_CACHE_FILE": str(self.cache),
            "CODEX_HOME": str(self.root), "CODEX_BIN": sys.executable,
        })
        env.start()
        self.addCleanup(env.stop)
        paths = mock.patch.multiple(self.dispatch, STATE_DIR=self.root, STATE_FILE=self.root / "state.json",
                                    LOCK_FILE=self.root / "state.lock", RUNS_DIR=self.root / "runs",
                                    WORKTREES_DIR=self.root / "trees")
        paths.start()
        self.addCleanup(paths.stop)

    def cli(self, *argv):
        args = self.dispatch.build_parser().parse_args(argv)
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = getattr(self.dispatch, "cmd_" + args.subcommand)(args)
        self.assertEqual(code, 0, output.getvalue())
        return json.loads(output.getvalue())

    def test_codex_backend_defaults_and_alias(self):
        self.assertEqual(self.dispatch.SUPPORTED_BACKEND, "codex")
        self.assertFalse(hasattr(self.dispatch, "VALID_BACKENDS"))
        parser = self.dispatch.build_parser()
        for cmd, required in (("run", ["--prompt", "fix"]), ("batch", ["--manifest", "tasks.json"]),
                              ("resume", ["--prompt", "next"]), ("review", [])):
            help_buf = io.StringIO()
            with contextlib.redirect_stdout(help_buf), self.assertRaises(SystemExit):
                parser.parse_args([cmd, "--help"])
            self.assertNotIn("{codex,auto}", help_buf.getvalue())
            self.assertEqual(parser.parse_args([cmd, *required]).backend, "codex")
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                parser.parse_args([cmd, *required, "--backend", "other-cli"])
        for cmd, required in (("run", ["--prompt", "docs", "--isolation", "inplace"]), ("review", []),
                              ("resume", ["--prompt", "continue", "--session-id", "fixture"])):
            preview = self.cli(cmd, "--cwd", str(self.root), "--backend", "auto", "--dry-run", *required)
            self.assertEqual(preview["backend"], "codex")
            self.assertEqual(preview["command"][:2], [os.path.realpath(sys.executable), "exec"])

    def test_cli_model_and_effort_validation(self):
        parser = self.dispatch.build_parser()
        for command in ("run", "resume", "review"):
            for flag, value in [
                ("--effort", "extreme"), ("--effort", 'high"\ninvalid=true'), ("--model", "line\n"),
                ("--model", "bad/model;extra"), ("--model", '"quoted"'), ("--model", "x" * 161), ("--model", ""),
            ]:
                with self.subTest(command=command, flag=flag, value=value), contextlib.redirect_stderr(io.StringIO()):
                    with self.assertRaises(SystemExit) as error:
                        parser.parse_args([command, "--prompt", "test", flag, value])
                    self.assertEqual(error.exception.code, 2)
            for level in self.dispatch.VALID_EFFORTS:
                args = parser.parse_args([command, "--prompt", "test", "--effort", level, "--model", "org/model.v2:fast@a-b_c"])
                self.assertEqual(args.model, "org/model.v2:fast@a-b_c")
                self.assertEqual(args.effort, level)

    def test_cache_precedence_filters_and_frontier_roles(self):
        models = [
            {"slug": "gpt-6.10-sol", "priority": 0, "context_window": 500000},
            {"slug": "gpt-6.10-astra", "priority": 2, "context_window": 300000,
             "supported_reasoning_levels": [{"effort": "high"}, {"effort": "invalid"}]},
            {"slug": "gpt-6.2-astra", "priority": 0},
            {"slug": "gpt-7-hidden", "visibility": "hide"},
            {"slug": "gpt-7-private", "supported_in_api": False},
            {"slug": "gpt-999 ;invalid"},
        ]
        self.cache.write_text(json.dumps({"models": models}))
        hard = dict(difficulty="hard", prompt="work")
        target = self.dispatch.resolve_model_and_effort(**hard)
        self.assertEqual((target["model"], target["effort"]), ("gpt-6.10-astra", "high"))
        self.assertEqual(target["discovered_wide_fast"], "gpt-6.10-sol")
        self.assertEqual(self.dispatch.resolve_model_and_effort(**hard, prefer_wide=True)["model"], "gpt-6.10-sol")
        self.assertEqual(self.dispatch.resolve_model_and_effort(difficulty="low", prompt="edit")["model"], "gpt-6.10-sol")
        for _ in range(2):
            self.assertEqual(self.dispatch.resolve_model_and_effort(difficulty="medium", prompt="build")["model"],
                             "gpt-6.10-astra")
        self.assertFalse(self.dispatch.STATE_FILE.exists())
        desktop = self.root / "models_cache.codex_work_desktop.json"
        desktop.write_text(json.dumps([{"slug": "gpt-8-codex"}]))
        with mock.patch.dict(os.environ):
            del os.environ["AGY_MODELS_CACHE_FILE"]
            self.assertEqual(self.dispatch.discover_frontier_models()["source_file"], str(self.cache))
            self.cache.write_bytes(b"\xff")
            catalog = self.dispatch.discover_frontier_models()
            self.assertEqual((catalog["source_file"], catalog["wide_fast"]["slug"]), (str(desktop), "gpt-8-codex"))
        self.assertEqual(self.dispatch.resolve_model_and_effort(**hard)["model"], "gpt-6.2-astra")
        self.cache.unlink()
        catalog = self.dispatch.discover_frontier_models()
        self.assertFalse(catalog["exists"])
        self.assertEqual(catalog["listed_models"], [])
        self.assertEqual(catalog["wide_fast"]["slug"], "gpt-6.2-sol")

    def test_batch_alias_order_and_manifest_checks(self):
        manifest = self.root / "batch.json"
        argv = ["batch", "--backend", "auto", "--manifest", str(manifest), "--cwd", str(self.root), "--dry-run"]
        items = [{"prompt": "fix", "isolation": "inplace", "difficulty": d} for d in ("hard", "low")]
        manifest.write_text(json.dumps({"tasks": items}))
        batch = self.cli(*argv)
        self.assertEqual(batch["batch_failed"], 0)
        self.assertEqual([r["backend"] for r in batch["results"]], ["codex", "codex"])
        self.assertEqual([r["routing"]["model"] for r in batch["results"]], ["gpt-6.2-astra", "gpt-6.2-sol"])
        for field, value, message in [
            ("effort", "unknown", "Invalid reasoning effort"), ("model", "bad id", "Invalid model"),
            ("backend", "other-cli", "Unsupported backend"), ("sandbox", "invalid", "Unsupported sandbox"),
            ("network", "false", "network must be true or false"), ("task_id", "../outside", "single path"),
        ]:
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, message):
                manifest.write_text(json.dumps([{"prompt": "fix", field: value}]))
                self.cli(*argv)
        manifest.write_text(json.dumps([{"prompt": "fix", "sandbox": "read-only", "network": True, "network_approved": True}]))
        with self.assertRaisesRegex(ValueError, "--network requires"):
            self.cli(*argv)
        # Manifest item with network=True but without network_approved=True must be rejected
        manifest.write_text(json.dumps([{"prompt": "fix", "isolation": "inplace", "network": True}]))
        with self.assertRaisesRegex(ValueError, "--network-approved"):
            self.cli(*argv)

    def test_run_resume_review_status_cleanup(self):
        py_helper = self.root / "fake_codex.py"
        py_helper.write_text(
            "import json, pathlib, sys\n"
            "if '--version' in sys.argv:\n"
            "    print('codex-cli 1.2.3')\n"
            "    sys.exit(0)\n"
            "prompt = sys.stdin.read()\n"
            "output = pathlib.Path(sys.argv[sys.argv.index('-o') + 1])\n"
            "report = json.dumps({'status': 'completed', 'summary': prompt, 'verification_passed': True})\n"
            "output.write_text(prompt if 'review' in sys.argv else report, encoding='utf-8')\n"
            "print(json.dumps({'type': 'thread.started', 'thread_id': 'review-session' if 'review' in sys.argv else 'task-session'}))\n",
            encoding="utf-8",
        )
        run_process = self.dispatch.run_subprocess_with_timeout

        def run_fixture(cmd, **kwargs):
            self.assertEqual(os.path.realpath(cmd[0]), os.path.realpath(sys.executable))
            return run_process([sys.executable, str(py_helper), *cmd[1:]], **kwargs)
        repo = self.root / "example repo"
        repo.mkdir()
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        subprocess.run(["git", "-C", str(repo), "-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture",
                        "commit", "--allow-empty", "-qm", "initial"], check=True)
        with mock.patch.object(self.dispatch, "run_subprocess_with_timeout", side_effect=run_fixture):
            with mock.patch.object(self.dispatch, "list_codex_candidates", return_value=[]):
                self.assertTrue(self.cli("health")["healthy"])
            # Network without explicit approval fails
            with self.assertRaisesRegex(ValueError, "--network-approved"):
                self.cli("run", "--cwd", str(repo), "--task-id", "blocked-net", "--prompt", "net", "--network")
            run = self.cli("run", "--cwd", str(repo), "--task-id", "demo", "--prompt", "update source",
                           "--network", "--network-approved", "--approval-policy", "on-request", "--difficulty", "hard")
            self.assertTrue(pathlib.Path(run["workdir"]).is_dir())
            self.assertEqual((run["session_id"], run["branch"]), ("task-session", "agy-worker/demo"))
            self.assertEqual(run["approval_policy"], "on-request")
            self.assertEqual(run["model_used"], "gpt-6.2-astra")
            # Resume MUST NOT silently inherit network=True from original task
            resume = self.cli("resume", "--session-id", run["session_id"], "--prompt", "inspect",
                              "--backend", "auto")
            self.assertEqual((resume["task_id"], resume["model_used"]), ("demo", run["model_used"]))
            self.assertFalse(resume["network"])
            self.assertEqual(resume["approval_policy"], "on-request")
            self.assertEqual(self.cli("status", "--task-id", "demo")["network"], resume["network"])
            review = self.cli("review", "--backend", "auto", "--task-id", "demo", "--base", "HEAD",
                              "--prompt", "check the diff")
            self.assertEqual((review["review_model"], review["sandbox"]), ("gpt-6.2-sol", "read-only"))
            for instruction in ("dist/", "node_modules/", "relative to HEAD", "check the diff"):
                self.assertIn(instruction, review["review_summary"])
            self.assertEqual(self.cli("status", "--task-id", review["review_id"])["status"], "completed")
            self.assertTrue(self.cli("cleanup", "--task-id", "demo", "--delete-branch")["worktree_removed"])
            self.assertEqual(self.cli("status", "--task-id", "demo")["status"], "cleaned")

    @unittest.skipUnless(os.name == "nt", "Windows launcher format")
    def test_rejects_batch_binary_override(self):
        for extension in ("cmd", "bat"):
            wrapper = self.root / f"fixture.{extension}"
            wrapper.touch()
            with self.assertRaisesRegex(ValueError, "CODEX_BIN"):
                self.dispatch._validate_binary_override(str(wrapper), "CODEX_BIN")

    def test_legacy_tasks_and_damaged_state(self):
        tasks = {"old": {"session_id": "codex-session"}, "other": {"backend": "retired", "session_id": "old-session"}}
        self.dispatch.STATE_FILE.write_text(json.dumps({"tasks": tasks}))
        status = self.cli("status")
        self.assertEqual([r["task_id"] for r in status["tasks"]], ["old"])
        for command in ("cleanup", "review"):
            with self.assertRaisesRegex(ValueError, "Unknown task_id"):
                self.cli(command, "--task-id", "other")
        with self.assertRaisesRegex(ValueError, "does not belong to Codex"):
            self.cli("resume", "--session-id", "old-session", "--prompt", "next", "--dry-run")
        self.assertEqual(json.loads(self.dispatch.STATE_FILE.read_text())["tasks"], tasks)
        self.dispatch.STATE_FILE.write_text("truncated")
        with self.assertRaises(json.JSONDecodeError):
            self.cli("status")
        self.assertEqual(self.dispatch.STATE_FILE.read_text(), "truncated")

    def test_failed_cli_and_missing_session_surface_cleanly(self):
        with mock.patch.object(self.dispatch, "run_subprocess_with_timeout", return_value=(1, "", "CLI failed", False)):
            output = io.StringIO()
            args = self.dispatch.build_parser().parse_args(["run", "--cwd", str(self.root), "--isolation", "inplace", "--prompt", "check"])
            with contextlib.redirect_stdout(output):
                self.assertEqual(self.dispatch.cmd_run(args), 1)
        result = json.loads(output.getvalue())
        self.assertEqual(result["report"]["status"], "failed")
        self.assertEqual(self.cli("status", "--task-id", result["task_id"])["status"], "failed")
        with self.assertRaisesRegex(ValueError, "No session_id"):
            self.cli("resume", "--task-id", result["task_id"], "--prompt", "continue")
        error = subprocess.run([sys.executable, str(pathlib.Path(self.dispatch.__file__)), "resume", "--prompt", "test"],
                               capture_output=True, text=True, encoding="utf-8", errors="replace")
        self.assertEqual(error.returncode, 2)
        self.assertIn("No session_id", json.loads(error.stderr)["error"])

    def test_wave2_security_consistency_and_cross_platform_guards(self):
        # 1. --isolation auto on non-Git dir MUST NOT silently fall back to inplace for workspace-write
        with self.assertRaisesRegex(ValueError, "--isolation inplace"):
            self.dispatch.resolve_isolation("auto", "workspace-write", {"is_git_repo": False, "head_sha": None})
        # Read-only sandbox with auto isolation still allows inplace
        iso, _ = self.dispatch.resolve_isolation("auto", "read-only", {"is_git_repo": False, "head_sha": None})
        self.assertEqual(iso, "inplace")

        # 2. Environment variable whitelist strips host secrets
        with mock.patch.dict(os.environ, {
            "ANTIGRAVITY_CSRF_TOKEN": "secret-csrf",
            "OPENAI_API_KEY": "sk-test-secret",
            "GH_TOKEN": "ghp_secret",
            "AWS_SECRET_ACCESS_KEY": "aws-secret",
            "CODEX_HOME": str(self.root),
        }):
            sanitized = self.dispatch.build_exec_env()
            for leaked in ("ANTIGRAVITY_CSRF_TOKEN", "OPENAI_API_KEY", "GH_TOKEN", "AWS_SECRET_ACCESS_KEY"):
                self.assertNotIn(leaked, sanitized)
            self.assertEqual(sanitized.get("CODEX_HOME"), str(self.root))

        # 3. Missing structured report with exit_code=0 MUST NOT mark verification_passed=True
        missing = self.dispatch.parse_report_file(self.root / "absent.json", "plain text", "", 0)
        self.assertEqual(missing["status"], "completed")
        self.assertFalse(missing["verification_passed"])
        self.assertTrue(any("missing" in r.lower() for r in missing["risks_or_followups"]))

        # 4. Pre-exec state recording: state.json must contain status='running' WHILE subprocess runs
        observed_status = []
        def _fake_run(cmd, *, cwd, stdin_text, timeout, env=None):
            recorded = json.loads(self.dispatch.STATE_FILE.read_text(encoding="utf-8"))
            observed_status.append(recorded["tasks"]["pre-exec-task"]["status"])
            return 0, json.dumps({"type": "thread.started", "thread_id": "pre-exec-sess"}) + "\n", "", False

        result_file = self.root / "out-result.json"
        with mock.patch.object(self.dispatch, "run_subprocess_with_timeout", side_effect=_fake_run):
            run = self.cli("run", "--cwd", str(self.root), "--isolation", "inplace",
                           "--task-id", "pre-exec-task", "--result-file", str(result_file), "--prompt", "check")
        self.assertEqual(observed_status, ["running"])
        self.assertTrue(result_file.is_file())
        self.assertEqual(json.loads(result_file.read_text(encoding="utf-8"))["session_id"], "pre-exec-sess")
        self.assertEqual(run["approval_policy"], "on-failure")

        # 5. Real subprocess timeout kills child cleanly and returns rc=124, timed_out=True
        rc, _out, err, timed_out = self.dispatch.run_subprocess_with_timeout(
            [sys.executable, "-c", "import time; time.sleep(30)"],
            cwd=self.root,
            stdin_text=None,
            timeout=1,
        )
        self.assertEqual(rc, 124)
        self.assertTrue(timed_out)
        self.assertIn("Timed out", err)

        # 6. cmd_resume without existing task_record still syncs new session_id into state.json
        with mock.patch.object(
            self.dispatch,
            "run_subprocess_with_timeout",
            return_value=(0, json.dumps({"type": "thread.started", "thread_id": "rotated-sess-2"}) + "\n", "", False),
        ):
            res = self.cli("resume", "--cwd", str(self.root), "--session-id", "orphan-sess-1", "--prompt", "continue")
        self.assertEqual(res["session_id"], "rotated-sess-2")
        synced = self.cli("status", "--task-id", res["task_id"])
        self.assertEqual(synced["session_id"], "rotated-sess-2")

        # 7. cmd_cleanup marks partial_cleaned when branch deletion fails
        repo = self.root / "partial-repo"
        repo.mkdir()
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        subprocess.run(["git", "-C", str(repo), "-c", "user.email=a@b.c", "-c", "user.name=a",
                        "commit", "--allow-empty", "-qm", "init"], check=True)
        wt, br = self.dispatch.create_worktree(str(repo), "unmerged", "HEAD")
        (wt / "unmerged.txt").write_text("change", encoding="utf-8")
        subprocess.run(["git", "-C", str(wt), "add", "unmerged.txt"], check=True)
        subprocess.run(["git", "-C", str(wt), "-c", "user.email=a@b.c", "-c", "user.name=a",
                        "commit", "-qm", "unmerged commit"], check=True)
        with self.dispatch.locked_state() as st:
            st["tasks"]["unmerged"] = {
                "task_id": "unmerged", "backend": "codex", "repo_root": str(repo),
                "worktree_path": str(wt), "branch": br, "status": "completed",
                "updated_at": self.dispatch.utc_now(),
            }
        cln = self.cli("cleanup", "--task-id", "unmerged", "--delete-branch")
        self.assertTrue(cln["worktree_removed"])
        self.assertFalse(cln["branch_deleted"])
        self.assertEqual(cln["status"], "partial_cleaned")
        self.assertEqual(self.cli("status", "--task-id", "unmerged")["status"], "partial_cleaned")

        # 8. Prune removes old terminal records while keeping running tasks intact
        with self.dispatch.locked_state() as st:
            st["tasks"]["keep-running"] = {"task_id": "keep-running", "backend": "codex", "status": "running", "updated_at": "2020-01-01T00:00:00+00:00"}
            st["tasks"]["old-done"] = {"task_id": "old-done", "backend": "codex", "status": "completed", "updated_at": "2020-01-01T00:00:00+00:00"}
        pruned = self.cli("prune", "--retention-days", "30")
        self.assertGreaterEqual(pruned["pruned_tasks"], 1)
        remaining = {t["task_id"] for t in self.cli("status")["tasks"]}
        self.assertIn("keep-running", remaining)
        self.assertNotIn("old-done", remaining)

    def test_hook_batch_manifest_and_windows_paths(self):
        script = self.hook.DISPATCH_SCRIPT
        net_manifest = self.root / "net-batch.json"
        net_manifest.write_text(json.dumps({"tasks": [{"prompt": "x", "network": True}]}), encoding="utf-8")
        res = self.hook.evaluate_hook({
            "toolCall": {
                "name": "run_command",
                "args": {"CommandLine": f'"{sys.executable}" "{script}" batch --manifest "{net_manifest}"'},
            }
        })
        self.assertEqual(res["decision"], "force_ask")

        off_manifest = self.root / "off-batch.json"
        off_manifest.write_text(json.dumps({"tasks": [{"prompt": "x"}]}), encoding="utf-8")
        res_ok = self.hook.evaluate_hook({
            "toolCall": {
                "name": "run_command",
                "args": {"CommandLine": f'"{sys.executable}" "{script}" batch --manifest "{off_manifest}"'},
            }
        })
        self.assertEqual(res_ok["decision"], "allow")

        # Missing manifest defers to standard approval instead of blindly allowing
        res_missing = self.hook.evaluate_hook({
            "toolCall": {
                "name": "run_command",
                "args": {"CommandLine": f'"{sys.executable}" "{script}" batch --manifest "{self.root / "missing.json"}"'},
            }
        })
        self.assertEqual(res_missing["decision"], "ask")

        # --network-approved in CLI still forces confirmation
        res_spoof = self.hook.evaluate_hook({
            "toolCall": {
                "name": "run_command",
                "args": {"CommandLine": f'"{sys.executable}" "{script}" run --network-approved --prompt "x"'},
            }
        })
        self.assertEqual(res_spoof["decision"], "force_ask")

    def test_hook_blocks_shell_chaining_and_gates_worker_merge(self):
        self.assertFalse(self.hook.is_pure_dispatch_command("python3 dispatch.py status && rm -rf /"))
        self.assertTrue(self.hook.has_unsafe_shell_syntax("echo a | cat"))

        res = self.hook.evaluate_hook(
            {
                "toolCall": {
                    "name": "run_command",
                    "args": {"CommandLine": "git merge agy-worker/feat-auth"},
                }
            }
        )
        self.assertEqual(res["decision"], "force_ask")
        self.assertEqual(self.hook.evaluate_hook(None)["decision"], "ask")

    def test_network_flag_command_building_and_guardrails(self):
        report_path = pathlib.Path("/tmp/report.json")
        workdir = pathlib.Path("/tmp/demo-repo")

        offline_cmd = self.dispatch.build_codex_exec_cmd(
            codex_bin="codex",
            workdir=workdir,
            model="gpt-6.2-sol",
            effort="high",
            sandbox="workspace-write",
            network=False,
            report_path=report_path,
            is_git_repo=True,
        )
        self.assertNotIn("sandbox_workspace_write.network_access=true", offline_cmd)
        self.assertIn("workspace-write", offline_cmd)

        net_cmd = self.dispatch.build_codex_exec_cmd(
            codex_bin="codex",
            workdir=workdir,
            model="gpt-6.2-sol",
            effort="high",
            sandbox="workspace-write",
            network=True,
            report_path=report_path,
            is_git_repo=True,
        )
        self.assertIn("sandbox_workspace_write.network_access=true", net_cmd)
        self.assertIn("workspace-write", net_cmd)
        self.assertNotIn("danger-full-access", net_cmd)

        resume_net_cmd = self.dispatch.build_codex_resume_cmd(
            codex_bin="codex",
            session_id="01a9-demo",
            model="gpt-6.2-sol",
            effort="high",
            sandbox="workspace-write",
            network=True,
            report_path=report_path,
            is_git_repo=True,
        )
        self.assertIn("sandbox_workspace_write.network_access=true", resume_net_cmd)

        with self.assertRaises(ValueError):
            self.dispatch.build_codex_exec_cmd(
                codex_bin="codex",
                workdir=workdir,
                model="gpt-6.2-sol",
                effort="high",
                sandbox="read-only",
                network=True,
                report_path=report_path,
                is_git_repo=True,
            )

    def test_hook_gates_network_dispatch_and_forbids_danger_mode(self):
        script = self.hook.DISPATCH_SCRIPT

        offline = self.hook.evaluate_hook(
            {
                "toolCall": {
                    "name": "run_command",
                    "args": {"CommandLine": f'"{sys.executable}" "{script}" run --cwd /tmp --prompt "fix bug"'},
                }
            }
        )
        self.assertEqual(offline["decision"], "allow")

        networked = self.hook.evaluate_hook(
            {
                "toolCall": {
                    "name": "run_command",
                    "args": {"CommandLine": f'"{sys.executable}" "{script}" run --cwd /tmp --network --prompt "sync api"'},
                }
            }
        )
        self.assertEqual(networked["decision"], "force_ask")
        self.assertFalse(self.hook.is_pure_dispatch_command(f'"{sys.executable}" "{script}" run --network --prompt "x"'))

        danger = self.hook.evaluate_hook(
            {
                "toolCall": {
                    "name": "run_command",
                    "args": {"CommandLine": f'"{sys.executable}" "{script}" run --sandbox danger-full-access --prompt "x"'},
                }
            }
        )
        self.assertEqual(danger["decision"], "ask")


if __name__ == "__main__":
    unittest.main()
