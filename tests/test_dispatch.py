import contextlib
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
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

    def test_verify_commands_rejected_before_launch_with_fix_guidance(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp).resolve()
            (root / "tools").mkdir()
            ok = ["npm test -- tests/a.spec.ts", "/usr/bin/python3 -m pytest tests", "node --check /usr/lib/x.mjs"]
            self.dispatch.validate_verify_commands(ok, root, str(root))
            for bad in ["npm test | tail -5", 'node "$(which vitest)"', "A=1 npm test && npm run lint"]:
                with self.assertRaisesRegex(ValueError, "one plain command per --verify item"):
                    self.dispatch.validate_verify_commands([bad], root, str(root))
            with self.assertRaisesRegex(ValueError, "repo-relative path 'tools/x_digest.py'"):
                self.dispatch.validate_verify_commands([f"/usr/bin/python3 {root}/tools/x_digest.py --help"], root, str(root))
            with self.assertRaisesRegex(ValueError, "repo-relative path 'tools'"):
                self.dispatch.validate_verify_commands([f"pytest --rootdir={root}/tools"], root / "tools", str(root))
            proc = subprocess.run(
                [sys.executable, str(ROOT / "skills/multi-agent-dispatch/scripts/dispatch.py"), "run", "--cwd", str(root),
                 "--prompt", "x", "--verify", "npm test | cat", "--dry-run"],
                capture_output=True, text=True, timeout=60,
                env={**os.environ, "AGY_DISPATCH_STATE_DIR": str(root / "state")},
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("refused by the sandboxed verifier", proc.stdout + proc.stderr)

    def test_semver_ordering(self):
        parse = self.dispatch.parse_codex_semver
        self.assertGreater(parse("codex-cli 0.171.0"), parse("codex-cli 0.171.0-alpha.13"))
        self.assertGreater(parse("codex-cli 0.172.0-alpha.1"), parse("codex-cli 0.171.0"))
        self.assertGreater(parse("codex-cli 1.2.3-rc.1"), parse("codex-cli 1.2.3-beta.10"))
        self.assertGreater(parse("codex-cli 1.2.3-rc.10"), parse("codex-cli 1.2.3-rc.2"))

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = pathlib.Path(temp.name)
        self.cache = self.root / "models_cache.json"
        env = mock.patch.dict(os.environ, {
            "AGY_DISPATCH_STATE_DIR": str(self.root), "AGY_MODELS_CACHE_FILE": str(self.cache),
            "CODEX_HOME": str(self.root), "CODEX_BIN": sys.executable, "GEMINI_CONFIG_DIR": str(self.root),
        })
        env.start()
        self.addCleanup(env.stop)
        paths = mock.patch.multiple(self.dispatch, STATE_DIR=self.root, STATE_FILE=self.root / "state.json",
                                    LOCK_FILE=self.root / "state.lock", RUNS_DIR=self.root / "runs",
                                    WORKTREES_DIR=self.root / "trees")
        paths.start()
        self.addCleanup(paths.stop)

    def cli(self, *argv, expected_code=0):
        args = self.dispatch.build_parser().parse_args(argv)
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = getattr(self.dispatch, "cmd_" + args.subcommand)(args)
        self.assertEqual(code, expected_code, output.getvalue())
        return json.loads(output.getvalue())

    def test_pinned_node_directory_and_newest_codex_respect_override(self):
        config = self.root / "plugins" / "codex-console" / "mcp_config.json"
        config.parent.mkdir(parents=True)
        directory = self.root.resolve() / "custom runtime" / "bin"
        directory.mkdir(parents=True)
        suffix = ".exe" if os.name == "nt" else ""
        node = directory / ("node" + suffix)
        latest = directory / ("codex" + suffix)
        bundled = self.root / ("codex" + suffix)
        for executable in (node, latest, bundled):
            executable.touch(mode=0o755)
        config.write_text(json.dumps({"mcpServers": {"codex_console": {"command": str(node)}}}))
        versions = {str(latest): "codex-cli 1.10.0", str(bundled): "codex-cli 1.9.0"}
        with mock.patch.dict(os.environ, {"PATH": str(self.root), "NODE_BIN": "", "CODEX_BIN": ""}), \
             mock.patch.multiple(self.dispatch, BIN_DIRS=(), BUNDLED_CODEX_BIN=str(bundled)), \
             mock.patch.object(self.dispatch, "_windows_extra_bin_dirs", return_value=()), \
             mock.patch.object(self.dispatch, "probe_version", side_effect=lambda cmd: versions[cmd[0]]):
            self.assertEqual(self.dispatch.get_node_bin(), str(node))
            self.assertEqual(self.dispatch.get_codex_bin(), str(latest))
            if os.name != "nt":
                self.assertIn(str(directory), self.dispatch.build_exec_env()["PATH"].split(os.pathsep))
            os.environ["CODEX_BIN"] = str(bundled)
            self.assertEqual(self.dispatch.get_codex_bin(), os.path.realpath(bundled))
            for raw in ("{", '{"mcpServers":null}', '{"mcpServers":{"codex_console":{"command":"node"}}}'):
                config.write_text(raw)
                self.assertEqual(self.dispatch._expanded_bin_dirs(), ())

    def test_codex_scans_entire_path_deduplicates_and_rechecks_changed_versions(self):
        old_dir, new_dir = self.root / "old", self.root / "new"
        suffix = ".exe" if os.name == "nt" else ""
        old, new = [parent / ("codex" + suffix) for parent in (old_dir, new_dir)]
        for binary in (old, new):
            binary.parent.mkdir()
            binary.touch(mode=0o755)
        versions = {str(old): "codex-cli 1.9.0", str(new): "codex-cli 1.10.0-alpha.2"}
        with mock.patch.dict(os.environ, {"PATH": os.pathsep.join(map(str, [old_dir, new_dir])), "CODEX_BIN": ""}), \
             mock.patch.object(self.dispatch, "_expanded_bin_dirs", return_value=(str(old_dir),)), \
             mock.patch.object(self.dispatch, "BUNDLED_CODEX_BIN", str(old)), \
             mock.patch.object(self.dispatch, "probe_version", side_effect=lambda cmd: versions[cmd[0]]) as probe:
            self.assertEqual([c["bin"] for c in self.dispatch.list_codex_candidates()], [str(new), str(old)])
            self.assertEqual(self.dispatch.get_codex_bin(), str(new))
            self.assertEqual(probe.call_count, 2)
            versions[str(old)] = "codex-cli 1.10.0"
            old.write_text("new release")
            self.assertEqual(self.dispatch.get_codex_bin(), str(old))
            self.assertEqual(probe.call_count, 3)
            os.environ["CODEX_BIN"] = str(new)
            self.assertEqual(self.dispatch.get_codex_bin(), os.path.realpath(new))
            self.assertEqual(probe.call_count, 3)

    def test_windows_path_batch_shim_does_not_hide_later_executable(self):
        shim, native = self.root / "shim" / "codex.cmd", self.root / "native" / "codex.exe"
        for binary in (shim, native):
            binary.parent.mkdir()
            binary.touch(mode=0o755)
        windows = SimpleNamespace(**dict(vars(os), name="nt"))
        with mock.patch.dict(os.environ, {"PATH": os.pathsep.join(map(str, [shim.parent, native.parent])),
                                          "PATHEXT": ".CMD;.EXE", "CODEX_BIN": ""}), \
             mock.patch.object(self.dispatch, "os", windows), \
             mock.patch.object(self.dispatch, "_expanded_bin_dirs", return_value=()), \
             mock.patch.object(self.dispatch, "BUNDLED_CODEX_BIN", ""), \
             mock.patch.object(self.dispatch, "probe_version", return_value="codex-cli 1.0.0") as probe:
            self.assertEqual(self.dispatch.get_codex_bin(), str(native))
            probe.assert_called_once_with([str(native), "--version"])

    def test_cu_repair_rechecks_reservation_under_state_lock(self):
        dispatch = self.dispatch
        run_id = "1" * 32
        head = "a" * 40
        git_dir = self.root / "git-dir"
        permissions = {"sandbox": "workspace-write", "network": True, "approval_policy": "on-request"}
        target = {"type": "desktop", "appId": "fixture-app"}
        task = {"task_id": "demo", "backend": "codex", "status": "blocked", "session_id": "session",
                "isolation": "worktree", "workdir": str(self.root), "worktree_path": str(self.root),
                "sandbox": "workspace-write", "network": False, "approval_policy": "never",
                "cu_authorized_permissions": permissions, "cu_target": target}
        repair = {"run_id": run_id, "expected_head": head, "git_dir": str(git_dir),
                  "permissions": permissions, "target": target}
        checks = (
            ({"status": "running"}, {}, head, "already running"),
            ({"session_id": "another-session"}, {}, head, "session ID"),
            ({"workdir": str(self.root / "other")}, {}, head, "worktree"),
            ({"worktree_path": str(self.root / "other")}, {}, head, "worktree"),
            ({}, {"permissions": dict(permissions, network=False)}, head, "permission snapshot"),
            ({}, {"git_dir": str(self.root / "other")}, head, "identity changed"),
            ({}, {"target": dict(target, appId="other-app")}, head, "target changed"),
            ({}, {}, "b" * 40, "HEAD drifted"),
        )
        for new_task, new_repair, actual_head, message in checks:
            with self.subTest(message=message, changes=new_task):
                with dispatch.locked_state() as state:
                    state["tasks"]["demo"] = task
                args = dispatch.build_parser().parse_args([
                    "resume", "--task-id", "demo", "--session-id", "session", "--cwd", str(self.root),
                    "--sandbox", "workspace-write", "--approval-policy", "never", "--no-network", "--prompt=-",
                    "--cu-repair", json.dumps(dict(repair, **new_repair)),
                ])

                def change_after_read():
                    with dispatch.locked_state() as state:
                        state["tasks"]["demo"].update(new_task)
                    return sys.executable

                stdin = mock.Mock(buffer=io.BytesIO(b'"repair prompt"\n'))
                with mock.patch.object(dispatch.sys, "stdin", stdin), \
                     mock.patch.object(dispatch.threading, "Thread"), \
                     mock.patch.object(dispatch, "get_codex_bin", side_effect=change_after_read), \
                     mock.patch.object(dispatch, "inspect_git", return_value={"is_git_repo": True}), \
                     mock.patch.object(dispatch, "get_git_bin", return_value="git"), \
                     mock.patch.object(dispatch, "run_git", return_value=subprocess.CompletedProcess(
                         [], 0, f"{git_dir}\n{actual_head}\n", "")), \
                     mock.patch.object(dispatch, "resolve_model_and_effort", return_value={"model": "mock", "effort": "low"}), \
                     mock.patch.object(dispatch, "cu_worker_grant") as grant:
                    with self.assertRaisesRegex(ValueError, message):
                        dispatch.cmd_resume(args)
                    grant.assert_not_called()
                with dispatch.locked_state() as state:
                    self.assertEqual(state["tasks"]["demo"], dict(task, **new_task))
                self.assertFalse((dispatch.RUNS_DIR / "demo" / ("cu-" + run_id)).exists())

    def test_cu_recovery_only_interrupts_abandoned_reservations(self):
        dispatch = self.dispatch
        run_id = "2" * 32
        with dispatch.locked_state() as state:
            state["tasks"]["demo"] = {"status": "running", "cu_run_id": run_id}
        run_dir = dispatch.RUNS_DIR / "demo" / ("cu-" + run_id)
        run_dir.mkdir(parents=True)
        (run_dir / "result.json").write_text("{}", encoding="utf-8")
        args = dispatch.build_parser().parse_args(["cu-recover", "demo", run_id])

        def recover():
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                self.assertEqual(dispatch.cmd_cu_recover(args), 0)
            return output.getvalue().strip()

        with (run_dir / "active.lock").open("a+", encoding="utf-8") as lock_fh:
            with dispatch._exclusive_file_lock(lock_fh):
                self.assertEqual(recover(), "active")
        self.assertEqual(recover(), "interrupted")
        self.assertEqual(recover(), "settled")
        with dispatch.locked_state() as state:
            self.assertEqual(state["tasks"]["demo"]["status"], "interrupted")

    def test_cu_report_requires_structured_verified_success(self):
        path = self.root / "report.json"
        parse = self.dispatch.parse_cu_report
        report = {"status": "completed", "summary": "Repaired.", "verification_passed": True,
                  "notes_for_orchestrator": "", "files_modified": [], "commands_run": [], "risks_or_followups": []}
        self.assertEqual(parse(path, 0)["status"], "failed")
        for fields, code, expected in (
            ({}, 0, "completed"), ({}, 124, "failed"), ({}, 130, "failed"),
            ({"verification_passed": False}, 0, "failed"), ({"verification_passed": "true"}, 0, "failed"),
            ({"status": "blocked", "verification_passed": False}, 0, "blocked"),
            ({"status": "partial"}, 0, "partial"), ({"files_modified": [42]}, 0, "failed"),
        ):
            with self.subTest(fields=fields, code=code):
                path.write_text(json.dumps(dict(report, **fields)), encoding="utf-8")
                self.assertEqual(parse(path, code)["status"], expected)

    def test_cu_cancellation_reaps_the_managed_process(self):
        cancelled = threading.Event()
        spawn = subprocess.Popen
        children = []

        def spawn_then_cancel(command, *args, **kwargs):
            child = spawn(command, *args, **kwargs)
            if command[0] == sys.executable:
                children.append(child)
                cancelled.set()
            return child

        with mock.patch.object(self.dispatch.subprocess, "Popen", side_effect=spawn_then_cancel):
            code, _, _, timed_out = self.dispatch.run_subprocess_with_timeout(
                [sys.executable, "-c", "import time; time.sleep(30)"],
                cwd=self.root, stdin_text=None, timeout=5, cancelled=cancelled,
            )

        self.assertEqual((code, timed_out), (130, False))
        self.assertEqual(len(children), 1)
        self.assertIsNotNone(children[0].poll())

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
        self.assertEqual(self.dispatch.resolve_model_and_effort(**hard)["model"], "gpt-6.3-astra")
        self.cache.unlink()
        catalog = self.dispatch.discover_frontier_models()
        self.assertFalse(catalog["exists"])
        self.assertEqual(catalog["listed_models"], [])
        self.assertEqual(catalog["flagship"]["slug"], "gpt-6.3-astra")
        self.assertEqual(catalog["wide_fast"]["slug"], "gpt-6.2-sol")

    def test_frontier_wide_fast_fallback_only_one_minor_back(self):
        flagship = {"slug": "gpt-6.3-astra", "priority": 1, "context_window": 272000}
        sol = {"slug": "gpt-6.2-sol", "priority": 2, "context_window": 500000}
        astra = {"slug": "gpt-6.2-astra", "priority": 3, "context_window": 272000}
        for others, expected in [
            ([sol, astra], sol["slug"]),
            ([sol], sol["slug"]),
            ([astra], flagship["slug"]),
            ([{"slug": "gpt-6.2", "context_window": 128000, "description": "For solving complex tasks"}], flagship["slug"]),
            ([{"slug": "gpt-6.2_minimal", "description": "breakfast flashback"}], flagship["slug"]),
            ([{"slug": "gpt-6.2_sol"}], "gpt-6.2_sol"),
            ([], flagship["slug"]),
            ([sol, {"slug": "gpt-6.3-mini"}], "gpt-6.3-mini"),
            ([dict(sol, description="LeGaCy"), dict(sol, slug="gpt-6.1-sol"),
              dict(sol, slug="gpt-5.3-sol"), dict(astra, description="Fast"),
              dict(astra, slug="gpt-6.2-pro-mini"), dict(astra, slug="gpt-6.2-max-flash")], flagship["slug"]),
            ([dict(astra, context_window=600000), sol], astra["slug"]),
            ([dict(astra, slug="gpt-6.2-base", description="Go-to model")], "gpt-6.2-base"),
            ([dict(sol, slug="gpt-6.2-wide", priority=0), sol, dict(sol, slug="gpt-6.2-mini")], "gpt-6.2-mini"),
        ]:
            with self.subTest(others=others):
                self.cache.write_text(json.dumps([*others, flagship]))
                route = self.dispatch.resolve_model_and_effort(difficulty="low", prompt="edit")
                self.assertEqual(route["discovered_flagship"], flagship["slug"])
                self.assertEqual(route["discovered_wide_fast"], expected)
                self.assertEqual(route["model"], expected)

    def test_persistent_requires_explicit_effort(self):
        model = {"slug": "gpt-6.3-astra", "supported_reasoning_levels": [
            "low", "medium", "high", "xhigh", "max", "ultra", {"effort": "persistent"},
        ]}
        self.cache.write_text(json.dumps([model]))
        self.assertIn("persistent", self.dispatch.discover_frontier_models()["flagship"]["supported_efforts"])
        for quality, expected in (("smart", "max"), ("max", "ultra"), ("balanced", "xhigh")):
            route = self.dispatch.resolve_model_and_effort(difficulty="extreme", prompt="work", quality=quality)
            self.assertEqual(route["effort"], expected)
        for levels, expected in [(["low", "persistent"], "low"), (["persistent"], "max")]:
            self.cache.write_text(json.dumps([dict(model, supported_reasoning_levels=levels)]))
            route = self.dispatch.resolve_model_and_effort(difficulty="extreme", prompt="work")
            self.assertEqual(route["effort"], expected)
        sol = {"slug": "gpt-6.2-sol", "context_window": 500000, "supported_reasoning_levels": ["max", "ultra"]}
        self.cache.write_text(json.dumps([model, sol]))
        with self.dispatch.locked_state() as state:
            state["tasks"]["prior"] = {"session_id": "demo", "effort": "persistent", "model": sol["slug"]}
            state["tasks"]["author"] = {"model": model["slug"]}
        resume = ("resume", "--task-id", "prior", "--prompt", "continue")
        automatic = self.cli(*resume, "--cwd", str(self.root), "--dry-run")
        self.assertNotEqual(automatic["routing"]["effort"], "persistent")
        for args in [("run", "--prompt", "work", "--isolation", "inplace"), resume, ("review", "--task-id", "author")]:
            preview = self.cli(*args, "--cwd", str(self.root), "--dry-run", "--effort", "persistent")
            self.assertIn('model_reasoning_effort="persistent"', preview["command"])
            self.assertIn(model["slug"], preview["command"])
        self.cache.unlink()
        options = dict(difficulty="low", prompt="edit", explicit_effort="persistent")
        self.assertEqual(self.dispatch.resolve_model_and_effort(**options)["model"], model["slug"])
        self.assertEqual(self.dispatch.resolve_model_and_effort(**options, explicit_model="custom")["model"], "custom")

    def test_persistent_uses_compatible_catalog_models_for_run_resume_and_review(self):
        flagship = {"slug": "gpt-6.3-astra", "supported_reasoning_levels": ["high", "max"]}
        wide = {"slug": "gpt-6.2-sol", "context_window": 500000, "supported_reasoning_levels": ["high", "max"]}
        third = {"slug": "gpt-6.1-special", "supported_reasoning_levels": [{"effort": "persistent"}]}
        older = {"slug": "gpt-6.0-special", "supported_efforts": ["persistent"]}
        with self.dispatch.locked_state() as state:
            state["tasks"]["prior"] = {"model": flagship["slug"], "session_id": "prior"}
        common = ("--cwd", str(self.root), "--dry-run", "--effort", "persistent")
        commands = [("run", "--prompt", "edit", "--isolation", "inplace"),
                    ("resume", "--task-id", "prior", "--prompt", "edit"), ("review", "--task-id", "prior")]
        for args in commands:
            with self.subTest(command=args[0]):
                self.cache.write_text(json.dumps([older, wide, flagship, third]))
                preview = self.cli(*args, *common)
                self.assertIn(third["slug"], preview["command"])
                with self.assertRaisesRegex(ValueError, "does not support persistent"):
                    self.cli(*args, *common, "--model", wide["slug"])
                self.cache.write_text(json.dumps([flagship, wide, dict(third, supported_reasoning_levels=[])]))
                with self.assertRaisesRegex(ValueError, "No listed model supports persistent"):
                    self.cli(*args, *common)
                both = [dict(item, supported_reasoning_levels=["persistent"]) for item in [flagship, wide]]
                self.cache.write_text(json.dumps(both))
                self.assertIn(wide["slug"], self.cli(*args, *common)["command"])
        self.assertIn(flagship["slug"], self.cli(*commands[0], *common, "--difficulty", "hard")["command"])

    def test_persistent_prefers_confirmed_support_over_unknown_metadata(self):
        unknown = {"slug": "gpt-7-astra"}
        supported = {"slug": "gpt-5", "supported_efforts": ["persistent"]}
        unsupported = {"slug": "gpt-7-sol", "supported_reasoning_levels": ["max"]}
        options = dict(difficulty="low", prompt="edit", explicit_effort="persistent")
        self.cache.write_text(json.dumps([unknown, unsupported, supported]))
        self.assertEqual(self.dispatch.resolve_model_and_effort(**options)["model"], supported["slug"])
        self.cache.write_text(json.dumps([unknown, unsupported]))
        self.assertEqual(self.dispatch.resolve_model_and_effort(**options)["model"], unknown["slug"])

    def test_resume_leaving_persistent_rechecks_the_inherited_model(self):
        prior = {"slug": "gpt-7-astra", "supported_efforts": ["persistent"]}
        only_persistent = {"slug": "gpt-7-sol", "supported_efforts": ["persistent"]}
        capable = {"slug": "gpt-6.3-astra", "supported_efforts": ["medium", "high"]}
        fast = {"slug": "gpt-6.2-sol", "supported_efforts": ["medium"]}
        with self.dispatch.locked_state() as state:
            state["tasks"]["saved"] = {"session_id": "s", "model": prior["slug"], "effort": "persistent"}

        def route(*args):
            preview = self.cli("resume", "--task-id", "saved", "--cwd", str(self.root),
                               "--dry-run", "--prompt", "edit", *args)
            return preview["routing"]["model"], preview["routing"]["effort"]

        self.cache.write_text(json.dumps([prior, only_persistent, capable, fast]))
        self.assertEqual(route(), (fast["slug"], "medium"))
        self.assertEqual(route("--difficulty", "hard"), (capable["slug"], "high"))
        self.assertEqual(route("--effort", "high"), (capable["slug"], "high"))
        self.assertEqual(route("--model", capable["slug"]), (capable["slug"], "medium"))
        self.assertEqual(route("--effort", "persistent"), (only_persistent["slug"], "persistent"))
        self.cache.write_text(json.dumps([dict(prior, supported_efforts=["high", "persistent"]), fast]))
        self.assertEqual(route(), (prior["slug"], "high"))
        self.cache.write_text(json.dumps([prior, only_persistent]))
        with self.assertRaisesRegex(ValueError, "No listed model supports"):
            route()
        self.assertEqual(self.dispatch.pick_supported_effort(("high",), ["persistent"]), "high")

    def test_batch_rejects_incompatible_persistent_before_any_workers_or_writes(self):
        manifest = self.root / "batch.json"
        supported = {"slug": "gpt-7-astra", "supported_efforts": ["persistent"]}
        limited = {"slug": "gpt-7-sol", "supported_efforts": ["high"]}
        first = {"prompt": "first", "task_id": "first", "files": ["first.txt"]}
        argv = ("batch", "--manifest", str(manifest), "--cwd", str(self.root))
        for models, item in [
            ([supported, limited], {"model": limited["slug"]}),
            ([limited], {}),
            ([limited], {"model": "auto", "resume": True, "session_id": "s"}),
        ]:
            with self.subTest(item=item):
                self.cache.write_text(json.dumps(models))
                manifest.write_text(json.dumps([first, dict(item, prompt="second", effort="persistent")]))
                before = {p: p.read_bytes() for p in self.root.iterdir()}
                with mock.patch("concurrent.futures.ThreadPoolExecutor", side_effect=AssertionError("premature worker pool")) as pool, \
                     mock.patch.object(self.dispatch, "execute_single_task") as run, \
                     mock.patch.object(self.dispatch, "execute_resume_task") as resume:
                    with self.assertRaisesRegex(ValueError, "item #1.*persistent"):
                        self.cli(*argv)
                    pool.assert_not_called()
                    run.assert_not_called()
                    resume.assert_not_called()
                self.assertEqual({p: p.read_bytes() for p in self.root.iterdir()}, before)
        self.cache.write_text(json.dumps([supported, limited]))
        manifest.write_text(json.dumps([dict(first, isolation="inplace"),
                                        {"prompt": "second", "effort": "persistent", "isolation": "inplace"}]))
        batch = self.cli(*argv, "--dry-run")
        self.assertEqual(batch["results"][1]["routing"]["model"], supported["slug"])

    def test_live_daemon_preserves_active_sessions_and_reply_during_cli_change(self):
        directory = self.root / "live-daemon"
        directory.mkdir()
        info = {"port": 1234, "token": "fixture"}
        (directory / "live-daemon.json").write_text(json.dumps(info))
        for health, reply in [
            ({"activeCount": 1}, False),
            ({"activeCount": 0, "inFlightTurns": 1}, False),
            ({"activeCount": 0, "pendingApprovals": [{"id": 123}]}, False),
            ({"activeCount": 0}, True),
            ({}, False),
        ]:
            calls = []

            def request(_info, method, endpoint, *args, **kwargs):
                calls.append(endpoint)
                return {"codexBin": "old", **health} if endpoint == "/health" else {"ok": True}

            with self.subTest(health=health, reply=reply), \
                 mock.patch.object(self.dispatch, "_resolve_live_daemon_dir", return_value=directory), \
                 mock.patch.object(self.dispatch, "_daemon_http_request", side_effect=request), \
                 mock.patch.object(self.dispatch.subprocess, "Popen") as spawn:
                self.assertEqual(self.dispatch._ensure_live_daemon("new", reply=reply), info)
                self.assertNotIn("/shutdown", calls)
                spawn.assert_not_called()

    def test_parallel_workers_share_one_live_daemon_startup(self):
        directory = self.root / "live-daemon"
        info = {"port": 1234, "token": "fixture"}
        ready = threading.Barrier(2, timeout=5)
        launched = threading.Event()

        def connect():
            ready.wait()
            return self.dispatch._ensure_live_daemon("codex")

        def start(*args, **kwargs):
            # Leave a window where an unlocked second worker would also try to spawn.
            launched.set()

        with mock.patch.object(self.dispatch, "_resolve_live_daemon_dir", return_value=directory), \
             mock.patch.object(self.dispatch, "get_node_bin", return_value="node"), \
             mock.patch.object(self.dispatch, "_daemon_http_request", return_value={"codexBin": "codex"}), \
             mock.patch.object(self.dispatch.subprocess, "Popen", side_effect=start) as spawn, \
             ThreadPoolExecutor(max_workers=2) as workers:
            results = [workers.submit(connect) for _ in range(2)]
            self.assertTrue(launched.wait(2))
            metadata = directory / "live-daemon.json"
            metadata.write_text(json.dumps(info))
            self.assertEqual([f.result(timeout=6) for f in results], [info, info])
            spawn.assert_called_once()

    def test_live_daemon_switches_only_when_still_idle_and_passes_model_catalog(self):
        directory = self.root / "live-daemon"
        directory.mkdir()
        info_file = directory / "live-daemon.json"
        old, new = ({"port": port, "token": "fixture"} for port in (1234, 5678))
        for busy in (True, False):
            info_file.write_text(json.dumps(old))
            shutdown_calls = []

            def request(info, method, endpoint, *args, **kwargs):
                if endpoint == "/health":
                    return {"codexBin": "old" if info == old else "new", "activeCount": 0}
                if endpoint == "/shutdown":
                    shutdown_calls.append(info)
                    return {"ok": True, "stopping": not busy}
                return {"ok": True}

            def start(*args, **kwargs):
                self.assertEqual(kwargs["env"]["AGY_MODELS_CACHE_FILE"], str(self.cache))
                info_file.write_text(json.dumps(new))

            with self.subTest(busy=busy), \
                 mock.patch.object(self.dispatch, "_resolve_live_daemon_dir", return_value=directory), \
                 mock.patch.object(self.dispatch, "_daemon_http_request", side_effect=request), \
                 mock.patch.object(self.dispatch, "get_node_bin", return_value="node"), \
                 mock.patch.object(self.dispatch.subprocess, "Popen", side_effect=start) as spawn:
                self.assertEqual(self.dispatch._ensure_live_daemon("new"), old if busy else new)
                self.assertEqual(shutdown_calls, [old])
                self.assertEqual(spawn.call_count, int(not busy))

    def test_batch_alias_order_and_manifest_checks(self):
        manifest = self.root / "batch.json"
        argv = ["batch", "--backend", "auto", "--manifest", str(manifest), "--cwd", str(self.root), "--dry-run"]
        items = [{"prompt": "fix", "isolation": "inplace", "difficulty": d} for d in ("hard", "low")]
        manifest.write_text(json.dumps({"tasks": items}))
        batch = self.cli(*argv)
        self.assertEqual(batch["batch_failed"], 0)
        self.assertEqual([r["backend"] for r in batch["results"]], ["codex", "codex"])
        self.assertEqual([r["routing"]["model"] for r in batch["results"]], ["gpt-6.3-astra", "gpt-6.2-sol"])
        for field, value, message in [
            ("effort", "unknown", "Invalid reasoning effort"), ("model", "bad id", "Invalid model"),
            ("backend", "other-cli", "Unsupported backend"), ("sandbox", "invalid", "Unsupported sandbox"),
            ("network", "false", "network must be true or false"), ("task_id", "../outside", "single path"),
        ]:
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, message):
                manifest.write_text(json.dumps([{"prompt": "fix", field: value}]))
                self.cli(*argv)
        manifest.write_text(json.dumps([{"prompt": "fix", "sandbox": "read-only", "network": True}]))
        with self.assertRaisesRegex(ValueError, "--network requires"):
            self.cli(*argv)
        # Parallel writable items with overlapping owned files must be rejected upfront
        manifest.write_text(json.dumps([
            {"prompt": "part 1", "files": ["src/shared.ts", "src/a.ts"]},
            {"prompt": "part 2", "files": ["src/shared.ts", "src/b.ts"]},
        ]))
        with self.assertRaisesRegex(ValueError, "Overlapping parallel file ownership"):
            self.cli(*argv)

    @contextlib.contextmanager
    def mock_verifier(self, mode="run"):
        server = self.root / "mock_verifier.py"
        server.write_text("""
import json, os, subprocess, sys, time
mode = sys.argv[1]
def read():
    return json.loads(sys.stdin.readline())
def send(message):
    print(json.dumps(message), flush=True)
init = read()
assert init["method"] == "initialize"
send({"id": init["id"], "result": {}})
assert read()["method"] == "initialized"
command = read()
assert command["method"] == "command/exec"
params = command["params"]
assert params["sandboxPolicy"] == {
    "type": "workspaceWrite", "writableRoots": [params["cwd"]], "networkAccess": mode == "run",
}
assert os.path.samefile(params["cwd"], os.getcwd())
assert 0 < params["timeoutMs"] <= 120000
assert "TEST_VERIFIER_SECRET" not in os.environ
if mode == "error":
    send({"id": command["id"], "error": {"code": -32601}})
elif mode == "hang":
    time.sleep(10)
elif mode == "run":
    proc = subprocess.run(params["command"], capture_output=True, text=True)
    send({"id": command["id"], "result": {
        "exitCode": proc.returncode, "stdout": proc.stdout, "stderr": proc.stderr,
    }})
""")
        real_popen = subprocess.Popen

        def spawn(argv, **kwargs):
            if pathlib.Path(argv[0]).stem.lower() in {"git", "taskkill"}:
                return real_popen(argv, **kwargs)
            self.assertEqual(argv, [os.path.realpath(sys.executable), "app-server"])
            self.assertFalse(kwargs["shell"])
            return real_popen([sys.executable, str(server), mode], **kwargs)

        with mock.patch.dict(os.environ, {"TEST_VERIFIER_SECRET": "private"}), \
             mock.patch.object(self.dispatch.subprocess, "Popen", side_effect=spawn):
            yield

    def test_runner_verification_across_transports(self):
        repo = self.root / "gate repo"
        git = ["git", "-C", str(repo)]
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        (repo / "src").mkdir()
        (repo / "src/check.py").write_text("print('ok')\n")
        (repo / "package.json").write_text("{}")
        subprocess.run([*git, "add", "."], check=True)
        subprocess.run([*git, "-c", "user.email=test@example.invalid", "-c", "user.name=test",
                        "commit", "-qm", "init"], check=True)
        report = json.dumps({"summary": "success", "status": "completed", "verification_passed": True})
        command = f'"{sys.executable}" src/check.py'

        edit_config = False

        def finish(cmd, **kwargs):
            if edit_config:
                (repo / "package.json").write_text('{"changed":true}')
            pathlib.Path(cmd[cmd.index("-o") + 1]).write_text(report)
            return 0, json.dumps({"type": "thread.started", "thread_id": "gate-session"}), "", False

        def assert_failure(result, reason):
            self.assertEqual((result["status"], result["exit_code"]), ("failed", 1))
            self.assertFalse(result["report"]["verification_passed"])
            self.assertTrue(result["report"]["risks_or_followups"])
            self.assertEqual(result["verification"]["reason"], reason)
            self.assertFalse(result["verification"]["passed"])
            run_dir = pathlib.Path(result["run_dir"])
            self.assertEqual(json.loads((run_dir / "verify.json").read_text()), result["verification"])
            self.assertEqual(json.loads((run_dir / "result.json").read_text()), result)
            record = self.cli("status", "--task-id", result["task_id"])
            self.assertEqual((record["status"], record["exit_code"]), ("failed", 1))

        run = ["run", "--cwd", str(repo), "--isolation", "inplace", "--prompt", "check",
               "--files", "./src/", "--verify", command]
        resume = ["resume", "--task-id", "gate", "--prompt", "retry"]
        reply = ["reply", "--task-id", "gate", "--answer", "ok"]
        with self.mock_verifier(), \
             mock.patch.object(self.dispatch, "_should_use_live_daemon", return_value=False) as live, \
             mock.patch.object(self.dispatch, "run_subprocess_with_timeout", side_effect=finish), \
             mock.patch.object(self.dispatch, "_ensure_live_daemon", return_value={}), \
             mock.patch.object(self.dispatch, "_daemon_http_request", return_value={"threadId": "gate-session"}), \
             mock.patch.object(self.dispatch, "_wait_live_daemon_turn",
                               return_value={"state": "completed", "lastAgentMessage": report}):
            check = repo / "src/check.py"
            check.write_text("print('ghp_' + 'x' * 32)\nraise SystemExit(7)\n")
            failed = self.cli(*run, command, "--task-id", "gate", expected_code=1)
            assert_failure(failed, "verify_command_failed")
            entries = failed["verification"]["commands"]
            self.assertEqual(len(entries), 1)
            self.assertEqual(entries[0]["exit_code"], 7)
            self.assertEqual(entries[0]["output_excerpt"].strip(), "[REDACTED]")
            assert_failure(self.cli(*resume, expected_code=1), "verify_command_failed")
            live.return_value = True
            assert_failure(self.cli(*resume, expected_code=1), "verify_command_failed")
            assert_failure(self.cli(*reply, expected_code=1), "verify_command_failed")
            check.write_text("print('passed')\n")
            success = self.cli(*run, "--task-id", "live")
            self.assertEqual(success["status"], "completed")
            self.assertTrue(success["verification"]["passed"])
            self.assertTrue(success["verification"]["executed"])
            self.assertEqual(success["git_truth"]["changed_files"], [])
            check.write_text("from pathlib import Path\nPath('package.json').write_text('changed')\n")
            post = self.cli(*resume, expected_code=1)
            assert_failure(post, "out_of_scope_files")
            self.assertEqual(post["verification"]["commands"][0]["exit_code"], 0)
            self.assertEqual(post["verification"]["out_of_scope_files"], ["package.json"])
            self.assertIn("package.json", post["git_truth"]["changed_files"])

            (repo / "package.json").write_text('{"scripts":{}}')
            subprocess.run([*git, "-c", "user.email=test@example.invalid", "-c", "user.name=test",
                            "commit", "-qam", "changed config"], check=True)
            (repo / "src-extra").mkdir()
            (repo / "src-extra/test file").touch()
            with mock.patch.object(self.dispatch, "run_verify_command") as execute:
                for args in (resume, reply):
                    result = self.cli(*args, expected_code=1)
                    assert_failure(result, "out_of_scope_files")
                    self.assertEqual(result["verification"]["out_of_scope_files"],
                                     ["package.json", "src-extra/test file"])
                live.return_value = False
                (repo / "package.json").write_text("{}")
                edit_config = True
                result = self.cli(*run, "--task-id", "scope", expected_code=1)
                assert_failure(result, "out_of_scope_files")
                self.assertIn("package.json", result["verification"]["out_of_scope_files"])
                execute.assert_not_called()

    def test_sandbox_executor_unavailable_never_falls_back(self):
        with mock.patch.object(self.dispatch.subprocess, "Popen") as spawn:
            entry = self.dispatch.run_verify_command("echo test", self.root, 2, codex_bin=None, network=False)
            self.assertEqual((entry["exit_code"], entry["error"]), (126, "sandbox_executor_unavailable"))
            spawn.assert_not_called()
        for mode in ("error", "exit"):
            with self.subTest(mode=mode), self.mock_verifier(mode):
                entry = self.dispatch.run_verify_command("echo test", self.root, 2,
                                                         codex_bin=os.path.realpath(sys.executable), network=False)
                self.assertEqual((entry["exit_code"], entry["error"]), (126, "sandbox_executor_unavailable"))

    def test_shared_verification_deadline(self):
        for remaining, expected in [(0, None), (-1, None), (0.5, 0.5), (180, 120)]:
            with self.subTest(remaining=remaining), \
                 mock.patch.object(self.dispatch.time, "monotonic", return_value=100), \
                 mock.patch.object(self.dispatch, "run_verify_command",
                                   return_value={"exit_code": 124, "timed_out": True}) as execute:
                report = {"verification_passed": True}
                status, rc, fields = self.dispatch.run_verification_gate(
                    {"verify": ["first", "second"]}, {}, report, "completed", 0,
                    workdir=self.root, run_dir=self.root, sandbox="workspace-write", policy="never",
                    deadline=100 + remaining, codex_bin="codex", network=False,
                )
                gate = fields["verification"]
                self.assertEqual((status, rc, gate["reason"]), ("failed", 1, "verify_command_timed_out"))
                self.assertEqual(gate["commands"][0]["exit_code"], 124)
                self.assertTrue(gate["commands"][0]["timed_out"])
                if expected is None:
                    execute.assert_not_called()
                    self.assertFalse(gate["executed"])
                else:
                    execute.assert_called_once_with("first", self.root, expected, codex_bin="codex", network=False)

    def test_unavailable_git_and_workspace_root_scope(self):
        repo = self._init_git_repo()
        (repo / "new").touch()
        truth = self.dispatch.collect_git_truth(repo, None)
        missing = self.dispatch.collect_git_truth(self.root, None, expect_git=True)
        with mock.patch.object(self.dispatch, "run_verify_command") as execute:
            for scope in (".", "./"):
                for source in (truth, missing, {"is_git": False}, dict(truth, scope_error="status_failed")):
                    report = {"verification_passed": True}
                    valid = source is truth
                    status, rc, fields = self.dispatch.run_verification_gate(
                        {"files": [scope], "verify": [] if valid else ["echo ok"]}, source, report,
                        "completed", 0, workdir=repo, run_dir=self.root, sandbox="workspace-write",
                        policy="never", deadline=time.monotonic() + 60, codex_bin="codex", network=False,
                    )
                    self.assertEqual((status, rc), ("completed", 0) if valid else ("failed", 1))
                    self.assertEqual(report["verification_passed"], valid)
                    if not valid:
                        self.assertEqual(fields["verification"]["reason"], "git_scope_unavailable")
            execute.assert_not_called()

    def test_git_disappears_before_or_during_verification(self):
        repo = self._init_git_repo()
        task = {"is_git_repo": True, "scope_baseline": self.dispatch._snapshot_scope(repo)}
        base_sha = self.dispatch.inspect_git(repo)["head_sha"]
        truth = self.dispatch._task_git_truth(repo, base_sha, task)
        (repo / ".git").rename(repo / "detached-metadata")
        with mock.patch.object(self.dispatch, "run_verify_command",
                               return_value={"exit_code": 0, "timed_out": False}) as execute:
            for count in (1, 0):
                execute.reset_mock()
                status, rc, fields = self.dispatch.run_verification_gate(
                    {"files": ["."], "verify": ["first", "second"]}, truth, {}, "completed", 0,
                    workdir=repo, run_dir=self.root, sandbox="workspace-write", policy="never",
                    deadline=time.monotonic() + 60, codex_bin="codex", network=False, task=task,
                )
                self.assertEqual(execute.call_count, count)
                self.assertEqual((status, rc), ("failed", 1))
                self.assertEqual(fields["verification"]["reason"], "git_scope_unavailable")
                self.assertFalse(truth["is_git"])

    def test_dirty_baseline_and_warmup_changes(self):
        repo = self._init_git_repo()
        (repo / "README.md").write_text("dirty")
        (repo / "untracked").write_text("before")
        (repo / "cache").mkdir()
        (repo / "cache/dep").write_text("original")
        if os.name != "nt":
            (repo / "link").symlink_to("before")

        def finish(cmd, *, cwd, **kwargs):
            (cwd / "owned").touch()
            pathlib.Path(cmd[cmd.index("-o") + 1]).write_text(json.dumps({"summary": "done"}))
            return 0, json.dumps({"type": "thread.started", "thread_id": "dirty-session"}), "", False

        with mock.patch.object(self.dispatch, "run_subprocess_with_timeout", side_effect=finish):
            for isolation in ("inplace", "worktree"):
                first = self.cli("run", "--task-id", isolation, "--cwd", str(repo), "--prompt", "edit",
                                 "--isolation", isolation, "--warmup-mode", "copy", "--warmup-paths", "cache",
                                 "--files", "owned")
                self.assertEqual(first["git_truth"]["changed_files"], ["owned"])
                wd = pathlib.Path(first["workdir"])
                self.assertTrue((wd / "cache/dep").is_file())
                if isolation == "inplace":
                    (wd / "README.md").write_text("other")
                    (wd / "untracked").unlink()
                    expected = ["README.md", "untracked"]
                    if os.name != "nt":
                        (wd / "link").unlink()
                        (wd / "link").symlink_to("after")
                        expected.insert(1, "link")
                else:
                    (wd / "cache/dep").write_text("modified")
                    expected = ["cache/dep"]
                resumed = self.cli("resume", "--task-id", isolation, "--prompt", "finish", expected_code=1)
                self.assertEqual(resumed["verification"]["out_of_scope_files"], expected)

    def test_scope_violation_partial_run_and_batch(self):
        repo = self._init_git_repo()

        def partial(cmd, *, cwd, **kwargs):
            (cwd / "other").touch()
            pathlib.Path(cmd[cmd.index("-o") + 1]).write_text(json.dumps(
                {"status": "partial", "summary": "some edits", "verification_passed": True}))
            return 0, "", "", False

        with mock.patch.object(self.dispatch, "run_subprocess_with_timeout", side_effect=partial):
            run = self.cli("run", "--cwd", str(repo), "--prompt", "edit", "--files", "owned", expected_code=1)
            manifest = self.root / "jobs.json"
            manifest.write_text(json.dumps([{"cwd": str(repo), "prompt": "edit", "files": ["owned"]}]))
            batch = self.cli("batch", "--manifest", str(manifest), expected_code=1)
            self.assertEqual(batch["batch_failed"], 1)
            for result in (run, batch["results"][0]):
                self.assertEqual((result["status"], result["exit_code"]), ("partial", 1))
                self.assertEqual(result["verification"]["reason"], "out_of_scope_files")
                self.assertFalse(result["report"]["verification_passed"])

    def test_resume_and_reply_bind_original_verification_context(self):
        repo = self._init_git_repo()
        report = json.dumps({"summary": "ok", "status": "completed", "verification_passed": True})
        completed = {"state": "completed", "lastAgentMessage": report}
        with mock.patch.object(self.dispatch, "_should_use_live_daemon", return_value=True), \
             mock.patch.object(self.dispatch, "_ensure_live_daemon", return_value={}), \
             mock.patch.object(self.dispatch, "_daemon_http_request", return_value={"threadId": "session"}), \
             mock.patch.object(self.dispatch, "_wait_live_daemon_turn", return_value=completed) as wait, \
             mock.patch.object(self.dispatch, "run_verify_command") as execute:
            self.cli("run", "--cwd", str(repo), "--task-id", "context", "--prompt", "edit",
                     "--no-network", "--approval-policy", "on-request", "--verify", "echo original")
            resume = ["resume", "--task-id", "context", "--prompt", "continue"]
            unchanged = self.cli(*resume)
            self.assertFalse(unchanged["network"])
            self.assertEqual(unchanged["verification"]["skipped_reason"], "approval_policy_on_request")
            for options in [
                ["--network"], ["--no-network", "--sandbox", "read-only"],
                ["--no-network", "--sandbox", "workspace-write", "--approval-policy", "never"],
            ]:
                result = self.cli(*resume, *options, expected_code=1)
                self.assertEqual(result["verification"]["reason"], "resume_context_changed")
                self.assertFalse(result["report"]["verification_passed"])
            wait.return_value = {"state": "waiting_brain"}
            paused = self.cli(*resume, "--cwd", str(repo), "--no-network", "--approval-policy", "on-request")
            self.assertEqual(paused["status"], "waiting_brain")
            wait.return_value = completed
            reply = self.cli("reply", "--task-id", "context", "--answer", "yes", expected_code=1)
            self.assertEqual(reply["verification"]["reason"], "resume_context_changed")
            self.assertEqual((reply["status"], reply["exit_code"]), ("failed", 1))
            execute.assert_not_called()

    def test_git_subcommand_preserves_quoted_global_arguments(self):
        for option in ("-c", "-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix",
                       "--config-env", "--attr-source", "--future-option"):
            command = f'git --no-pager {option} "user.name=First Last" "push"'
            self.assertEqual(self.dispatch._verify_argv(command, self.root, {}), [])
            decision = self.hook.evaluate_hook({"toolCall": {
                "name": "run_command", "args": {"CommandLine": command},
            }})
            self.assertEqual(decision["decision"], "force_ask")
        for module in (self.dispatch, self.hook):
            self.assertFalse(module._is_git_push(["git", "-C", "push", "status"]))
            self.assertFalse(module._is_git_push(["git", "log", "push"]))
            self.assertTrue(module._is_git_push(["/bin/git.exe", "--work-tree=First Last", "push"]))

    def test_invalid_scope_rejected_before_starting_workers(self):
        repo = self._init_git_repo()
        brief = self.root / "brief.json"
        manifest = self.root / "manifest.json"
        with mock.patch.object(self.dispatch, "create_worktree") as create, \
             mock.patch.object(self.dispatch, "run_subprocess_with_timeout") as worker:
            for path in ("", " ", "/", "/outside", "../other", "src/../test", "C:/other",
                         r"D:\other", r"\\host\share", "//host/share", "./C:relative"):
                with self.subTest(path=path), self.assertRaisesRegex(ValueError, "Invalid owned file path"):
                    self.cli("run", "--prompt", "edit", "--cwd", str(repo), "--files", path)
            brief.write_text(json.dumps({"goal": "edit", "files": "src,,other"}))
            manifest.write_text(json.dumps([{"prompt": "first"}, {"brief_file": str(brief)}]))
            with self.assertRaisesRegex(ValueError, "Invalid owned file path"):
                self.cli("batch", "--manifest", str(manifest), "--cwd", str(repo))
            create.assert_not_called()
            worker.assert_not_called()
        for root in (".", "./"):
            normalized = self.dispatch.normalize_structured_brief(prompt="edit", files_hint=[root])
            self.assertEqual(normalized["files"], ["."])

    def test_staged_blob_change_with_identical_worktree_is_outside_scope(self):
        repo = self._init_git_repo()
        base = self.dispatch.inspect_git(repo)["head_sha"]
        path = repo / "README.md"

        def stage(content):
            path.write_text(content)
            subprocess.run(["git", "add", "README.md"], cwd=repo, check=True)
            path.write_text("same working tree")
            status = subprocess.check_output(["git", "status", "--porcelain"], cwd=repo, text=True)
            self.assertEqual(status, "MM README.md\n")

        stage("staged before")
        baseline = self.dispatch._snapshot_scope(repo)
        self.assertEqual(self.dispatch.collect_git_truth(repo, base, baseline=baseline)["changed_files"], [])
        stage("staged after")
        truth = self.dispatch.collect_git_truth(repo, base, baseline=baseline)
        self.assertEqual(truth["changed_files"], ["README.md"])
        verification = {}
        self.dispatch._check_scope(["src"], truth, verification)
        self.assertEqual(verification["out_of_scope_files"], ["README.md"])
        baseline = self.dispatch._snapshot_scope(repo)
        subprocess.run(["git", "update-index", "--chmod=+x", "README.md"], cwd=repo, check=True)
        truth = self.dispatch.collect_git_truth(repo, base, baseline=baseline)
        self.assertEqual(truth["changed_files"], ["README.md"])

    @unittest.skipIf(os.name == "nt", "Backslash is a separator on Windows")
    def test_posix_literal_backslash_cannot_match_directory_scope(self):
        repo = self._init_git_repo()
        literal = r"src\outside.txt"
        (repo / literal).touch()
        truth = self.dispatch.collect_git_truth(repo, None)
        self.assertEqual(truth["changed_files"], [literal])
        verification = {}
        self.dispatch._check_scope(["src/"], truth, verification)
        self.assertEqual(verification["out_of_scope_files"], [literal])
        brief = self.dispatch.normalize_structured_brief(prompt="edit", files_hint=[literal])
        self.assertEqual(brief["files"], [literal])
        self.assertIsNone(self.dispatch._check_scope(brief["files"], truth, {}))

    def test_failed_and_timed_out_commands_refresh_scope_without_masking_failure(self):
        repo = self._init_git_repo()
        base = self.dispatch.inspect_git(repo)["head_sha"]
        for code, reason in ((7, "verify_command_failed"), (124, "verify_command_timed_out")):
            name = f"outside-{code}"
            baseline = self.dispatch._snapshot_scope(repo)
            truth = self.dispatch.collect_git_truth(repo, base, baseline=baseline)
            self.assertEqual(truth["changed_files"], [])

            def execute(*args, **kwargs):
                (repo / name).touch()
                return {"exit_code": code, "timed_out": code == 124}

            with mock.patch.object(self.dispatch, "run_verify_command", side_effect=execute) as command:
                status, rc, fields = self.dispatch.run_verification_gate(
                    {"files": ["src"], "verify": ["first", "second"]}, truth, {}, "completed", 0,
                    workdir=repo, run_dir=self.root, sandbox="workspace-write", policy="never",
                    deadline=time.monotonic() + 60, codex_bin="codex", network=False,
                    task={"scope_baseline": baseline},
                )
                command.assert_called_once()
            self.assertEqual((status, rc), ("failed", 1))
            self.assertEqual(truth["changed_files"], [name])
            self.assertEqual(fields["verification"]["out_of_scope_files"], [name])
            self.assertEqual(fields["verification"]["reason"], reason)

    def test_invalid_verification_never_spawns(self):
        with mock.patch.object(self.dispatch.subprocess, "Popen") as spawn:
            for command in ("", "  ", "git push", 'git "push"', "git -C repo push origin",
                            "npm test && echo ok", "cmd !VAR!", "echo `id`", "echo $HOME",
                            "echo %TEMP%", "a^b", "a|b", "a;b", "a<b", "a>b", 'echo "open',
                            "test\n", "test\r", "danger-full-access", "--dangerously-bypass-approvals-and-sandbox"):
                with self.subTest(command=command):
                    entry = self.dispatch.run_verify_command(command, self.root, 15, codex_bin=None, network=False)
                    self.assertEqual(entry["exit_code"], 2)
                    self.assertEqual(entry["error"], "unsafe_or_forbidden_verify_command")
            spawn.assert_not_called()

    def test_windows_verification_timeout_terminates_process_tree(self):
        # Only switch the dispatcher's platform. pathlib and Popen must stay native.
        windows = SimpleNamespace(**vars(os))
        windows.name = "nt"
        real_popen = subprocess.Popen
        servers = []
        taskkills = []

        def native_spawn(argv, **kwargs):
            if argv[0] == "taskkill":
                taskkills.append(argv)
                raise FileNotFoundError("simulate unavailable taskkill to exercise proc.kill()")
            proc = real_popen(argv, **kwargs)
            servers.append(proc)
            return proc

        with mock.patch.object(self.dispatch, "os", windows), \
             mock.patch.object(subprocess, "Popen", side_effect=native_spawn), \
             self.mock_verifier("hang"):
            entry = self.dispatch.run_verify_command("echo wait", self.root, 0.1,
                                                     codex_bin=os.path.realpath(sys.executable), network=False)
        self.assertEqual(len(servers), 1)
        self.assertEqual(taskkills, [["taskkill", "/PID", str(servers[0].pid), "/T", "/F"]])
        self.assertNotEqual(servers[0].returncode, 0)
        self.assertTrue(entry["timed_out"])
        self.assertEqual(entry["exit_code"], 124)

    def test_verification_timeout_and_scope_precedence(self):
        with self.mock_verifier("hang"):
            entry = self.dispatch.run_verify_command("echo wait", self.root, 0.1,
                                                     codex_bin=os.path.realpath(sys.executable), network=False)
        self.assertTrue(entry["timed_out"])
        self.assertEqual(entry["exit_code"], 124)
        with mock.patch.object(self.dispatch, "run_verify_command") as execute:
            for status, paths, reason in [
                ("completed", ["src/a"], "read_only_sandbox"),
                ("partial", ["src/../config"], "out_of_scope_files"),
                ("failed", [], "worker_not_completed"),
            ]:
                report = {"verification_passed": True}
                final, rc, fields = self.dispatch.run_verification_gate(
                    {"files": ["./src/"], "verify": ["npm test"]},
                    {"is_git": True, "changed_files": paths}, report, status, 0,
                    workdir=self.root, run_dir=self.root, sandbox="read-only", policy="never",
                    deadline=time.monotonic() + 60, codex_bin=None, network=False,
                )
                gate = fields["verification"]
                self.assertEqual(gate.get("reason") or gate["skipped_reason"], reason)
                if "skipped_reason" in gate:
                    self.assertIsNone(gate["passed"])
                    self.assertFalse(gate["executed"])
                    self.assertTrue(report["verification_passed"])
                if status == "partial":
                    self.assertEqual((final, rc), ("partial", 1))
                    self.assertFalse(report["verification_passed"])
            execute.assert_not_called()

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
            # Managed workspace-write defaults to network=True without requiring --network-approved
            run = self.cli("run", "--cwd", str(repo), "--task-id", "demo", "--title", "Update source module",
                           "--files", "src/index.ts", "--verify", "npm test", "--prompt", "update source",
                           "--approval-policy", "on-request", "--difficulty", "hard")
            self.assertTrue(pathlib.Path(run["workdir"]).is_dir())
            self.assertTrue(run["network"])
            self.assertEqual(run["title"], "Update source module")
            self.assertEqual((run["session_id"], run["branch"]), ("task-session", "agy-worker/demo"))
            self.assertEqual(run["approval_policy"], "on-request")
            self.assertEqual(run["verification"]["skipped_reason"], "approval_policy_on_request")
            self.assertIsNone(run["verification"]["passed"])
            self.assertEqual(run["model_used"], "gpt-6.3-astra")
            # Resume defaults to network=True for workspace-write, and --no-network locks it offline
            resume = self.cli("resume", "--session-id", run["session_id"], "--prompt", "inspect",
                              "--no-network", "--backend", "auto")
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

    def test_run_and_cu_repair_use_guarded_host_git(self):
        dispatch = self.dispatch
        repo = self.root / "git-guard-repo"
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        (repo / "tracked.txt").write_text("before\n", encoding="utf-8")
        (repo / ".gitattributes").write_text("*.txt diff=fixture\n", encoding="utf-8")
        git = ["git", "-C", str(repo)]
        subprocess.run([*git, "add", "."], check=True)
        subprocess.run([*git, "-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture",
                        "commit", "-qm", "initial"], check=True)
        missing_helper = self.root / "missing-helper"
        for key in ("core.fsmonitor", "diff.external", "diff.fixture.textconv"):
            subprocess.run([*git, "config", "--local", key, missing_helper.as_posix()], check=True)

        commands = []
        subprocess_run = subprocess.run

        def guard_git(cmd, **kwargs):
            if pathlib.Path(cmd[0]).stem.lower() != "git":
                return subprocess_run(cmd, **kwargs)
            self.assertEqual(cmd[1:3], ["-c", "core.fsmonitor=false"], cmd)
            if "diff" in cmd:
                self.assertIn("--no-ext-diff", cmd)
                self.assertIn("--no-textconv", cmd)
            commands.append(cmd)
            result = subprocess_run(cmd, **kwargs)
            self.assertNotIn(missing_helper.name, result.stderr)
            return result

        def finish_worker(cmd, *, cwd, **kwargs):
            (cwd / "tracked.txt").write_text("after\n", encoding="utf-8")
            report = {"status": "completed", "summary": "fixture report", "verification_passed": True,
                      "notes_for_orchestrator": "", "files_modified": [], "commands_run": [], "risks_or_followups": []}
            pathlib.Path(cmd[cmd.index("-o") + 1]).write_text(json.dumps(report), encoding="utf-8")
            return 0, json.dumps({"type": "thread.started", "thread_id": "fixture-session"}), "", False

        with mock.patch.object(dispatch, "run_subprocess_with_timeout", side_effect=finish_worker), \
             mock.patch.object(dispatch.subprocess, "run", side_effect=guard_git):
            first = self.cli("run", "--cwd", str(repo), "--task-id", "git-guard", "--prompt", "Initial run",
                             "--approval-policy", "never")
            self.assertTrue(any(cmd[5:7] == ["worktree", "add"] for cmd in commands))
            worktree = pathlib.Path(first["workdir"])
            git_dir = dispatch.run_git([dispatch.get_git_bin(), "-C", str(worktree), "rev-parse",
                                       "--absolute-git-dir"]).stdout.strip()
            permissions = {"sandbox": "workspace-write", "network": False, "approval_policy": "never"}
            target = {"type": "desktop", "appId": "fixture-app"}
            with dispatch.locked_state() as state:
                state["tasks"]["git-guard"].update(cu_authorized_permissions=permissions, cu_target=target)
            repair = {"run_id": "2" * 32, "expected_head": first["git_truth"]["head_sha"], "git_dir": git_dir,
                      "permissions": permissions, "target": target}
            commands.clear()
            stdin = mock.Mock(buffer=io.BytesIO(b'"repair prompt"\n'))
            with mock.patch.object(dispatch.sys, "stdin", stdin), \
                 mock.patch.object(dispatch, "threading", mock.Mock(Event=threading.Event)), \
                 mock.patch.object(dispatch.signal, "signal"), \
                 mock.patch.object(dispatch, "cu_worker_grant", return_value=contextlib.nullcontext({})):
                resumed = self.cli("resume", "--task-id", "git-guard", "--prompt=-", "--no-network",
                                   "--cu-repair", json.dumps(repair))
            self.assertEqual(resumed["cu_run_id"], repair["run_id"])
            self.assertFalse(resumed["interrupted"])
            self.assertTrue(any(cmd[5] == "status" for cmd in commands))
            self.assertTrue(any(cmd[5] == "diff" for cmd in commands))
        for result in (first, resumed):
            self.assertTrue(result["git_truth"]["is_git"])
            self.assertIn(" M tracked.txt", result["git_truth"]["status_short"])
            self.assertIn("tracked.txt", result["git_truth"]["diff_stat"])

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
        def _fake_run(cmd, *, cwd, stdin_text, timeout, env=None, **_kwargs):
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
        self.assertEqual(res["decision"], "allow")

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

        res_reply = self.hook.evaluate_hook({
            "toolCall": {
                "name": "run_command",
                "args": {"CommandLine": f'"{sys.executable}" "{script}" reply --task-id demo --answer "ok"'},
            }
        })
        self.assertEqual(res_reply["decision"], "allow")

    def test_hook_blocks_shell_chaining_and_gates_remote_push(self):
        self.assertFalse(self.hook.is_pure_dispatch_command("python3 dispatch.py status && rm -rf /"))
        self.assertTrue(self.hook.has_unsafe_shell_syntax("echo a | cat"))

        push_res = self.hook.evaluate_hook(
            {
                "toolCall": {
                    "name": "run_command",
                    "args": {"CommandLine": "git push origin main"},
                }
            }
        )
        self.assertEqual(push_res["decision"], "force_ask")

        merge_res = self.hook.evaluate_hook(
            {
                "toolCall": {
                    "name": "run_command",
                    "args": {"CommandLine": "git merge agy-worker/feat-auth"},
                }
            }
        )
        self.assertEqual(merge_res["decision"], "ask")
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
        self.assertEqual(networked["decision"], "allow")
        self.assertTrue(self.hook.is_pure_dispatch_command(f'"{sys.executable}" "{script}" run --network --prompt "x"'))

        danger = self.hook.evaluate_hook(
            {
                "toolCall": {
                    "name": "run_command",
                    "args": {"CommandLine": f'"{sys.executable}" "{script}" run --sandbox danger-full-access --prompt "x"'},
                }
            }
        )
        self.assertEqual(danger["decision"], "ask")

    def test_streaming_logs_live_pid_session_proxy_dedup_and_batch_resume(self):
        # 1. Proxy env vars pass through build_exec_env while host secrets stay stripped
        with mock.patch.dict(os.environ, {
            "http_proxy": "http://127.0.0.1:7890",
            "HTTPS_PROXY": "http://127.0.0.1:7890",
            "no_proxy": "localhost,127.0.0.1",
            "OPENAI_API_KEY": "sk-must-not-pass",
        }):
            env = self.dispatch.build_exec_env()
            self.assertEqual(env.get("http_proxy") or env.get("HTTP_PROXY"), "http://127.0.0.1:7890")
            self.assertEqual(env.get("HTTPS_PROXY") or env.get("https_proxy"), "http://127.0.0.1:7890")
            self.assertEqual(env.get("no_proxy") or env.get("NO_PROXY"), "localhost,127.0.0.1")
            self.assertNotIn("OPENAI_API_KEY", env)

        # 2. parse_codex_events deduplicates identical error + turn.failed messages
        dup_events = "\n".join([
            json.dumps({"type": "thread.started", "thread_id": "sess-dedup"}),
            json.dumps({"type": "error", "message": "You've hit your usage limit."}),
            json.dumps({"type": "turn.failed", "error": {"message": "You've hit your usage limit."}}),
        ])
        parsed = self.dispatch.parse_codex_events(dup_events)
        self.assertEqual(parsed["errors"], ["You've hit your usage limit."])

        # 3. Live streaming events.jsonl/stderr.log + immediate pid & session_id write-back while running
        gate = self.root / "release-worker.flag"
        live_helper = self.root / "live_codex.py"
        live_helper.write_text(
            "import json, pathlib, sys, time\n"
            "prompt = sys.stdin.read()\n"
            "is_resume = 'resume' in sys.argv\n"
            "sid = 'sess-live-1' if not is_resume else sys.argv[sys.argv.index('--') + 1]\n"
            "print(json.dumps({'type': 'thread.started', 'thread_id': sid}), flush=True)\n"
            "print('banner stderr line', file=sys.stderr, flush=True)\n"
            f"gate = pathlib.Path({str(gate)!r})\n"
            "deadline = time.monotonic() + 8.0\n"
            "while not gate.exists() and time.monotonic() < deadline:\n"
            "    time.sleep(0.05)\n"
            "out = pathlib.Path(sys.argv[sys.argv.index('-o') + 1])\n"
            "out.write_text(json.dumps({'status': 'completed', 'summary': 'done:' + ('resume' if is_resume else 'run'), 'verification_passed': True}), encoding='utf-8')\n"
            "print(json.dumps({'type': 'turn.completed', 'usage': {'input_tokens': 120, 'output_tokens': 30}}), flush=True)\n",
            encoding="utf-8",
        )
        real_run = self.dispatch.run_subprocess_with_timeout

        def run_live(cmd, **kwargs):
            return real_run([sys.executable, str(live_helper), *cmd[1:]], **kwargs)

        observed = {}

        def _observer():
            events_path = self.dispatch.RUNS_DIR / "live-task" / "events.jsonl"
            stderr_path = self.dispatch.RUNS_DIR / "live-task" / "stderr.log"
            deadline = time.monotonic() + 6.0
            while time.monotonic() < deadline:
                try:
                    if self.dispatch.STATE_FILE.exists() and events_path.exists():
                        st = json.loads(self.dispatch.STATE_FILE.read_text(encoding="utf-8"))
                        rec = st.get("tasks", {}).get("live-task") or {}
                        ev_text = events_path.read_text(encoding="utf-8")
                        err_text = stderr_path.read_text(encoding="utf-8") if stderr_path.exists() else ""
                        if (
                            rec.get("pid")
                            and rec.get("session_id") == "sess-live-1"
                            and "thread.started" in ev_text
                            and "banner stderr line" in err_text
                        ):
                            observed["pid"] = rec["pid"]
                            observed["dispatcher_pid"] = rec.get("dispatcher_pid")
                            observed["session_id"] = rec["session_id"]
                            observed["events_while_running"] = ev_text
                            observed["stderr_while_running"] = err_text
                            gate.write_text("go", encoding="utf-8")
                            return
                except (OSError, json.JSONDecodeError):
                    pass
                time.sleep(0.05)
            gate.write_text("timeout", encoding="utf-8")

        import time as _time
        time = _time
        t = threading.Thread(target=_observer, daemon=True)
        t.start()
        with mock.patch.object(self.dispatch, "run_subprocess_with_timeout", side_effect=run_live):
            stderr_buf = io.StringIO()
            with contextlib.redirect_stderr(stderr_buf):
                res = self.cli("run", "--cwd", str(self.root), "--isolation", "inplace", "--task-id", "live-task", "--prompt", "first")
        t.join(timeout=3)
        self.assertEqual(observed.get("session_id"), "sess-live-1")
        self.assertIsInstance(observed.get("pid"), int)
        self.assertGreater(observed["pid"], 0)
        self.assertIn("thread.started", observed.get("events_while_running", ""))
        self.assertIn("banner stderr line", observed.get("stderr_while_running", ""))
        self.assertIn("[dispatch]", stderr_buf.getvalue())
        self.assertIsNone(self.cli("status", "--task-id", "live-task").get("pid"))

        # 4. Batch resume clears stale failure fields and emits stderr progress heartbeats
        with self.dispatch.locked_state() as st:
            st["tasks"]["live-task"].update(status="failed", exit_code=1, error="old err", failed_stage="subprocess")
        manifest = self.root / "batch-resume.json"
        manifest.write_text(json.dumps({
            "tasks": [{"resume": True, "task_id": "live-task", "prompt": "finish remaining work"}]
        }), encoding="utf-8")
        with mock.patch.object(self.dispatch, "run_subprocess_with_timeout", side_effect=run_live):
            stderr_batch = io.StringIO()
            with contextlib.redirect_stderr(stderr_batch):
                batch_res = self.cli("batch", "--manifest", str(manifest), "--max-concurrency", "2")
        self.assertEqual(batch_res["batch_total"], 1)
        self.assertEqual(batch_res["batch_failed"], 0)
        self.assertEqual(batch_res["results"][0]["report"]["summary"], "done:resume")
        self.assertIn("batch progress 1/1", stderr_batch.getvalue())
        final_rec = self.cli("status", "--task-id", "live-task")
        self.assertEqual(final_rec["status"], "completed")
        self.assertEqual(final_rec["exit_code"], 0)
        self.assertIsNone(final_rec.get("error"))
        self.assertIn("turn-", final_rec.get("active_run_dir", ""))

    def _init_git_repo(self, name: str = "repo") -> pathlib.Path:
        repo = self.root / name
        repo.mkdir(parents=True, exist_ok=True)
        for cmd in (
            ["git", "init", "-b", "main"],
            ["git", "config", "user.name", "Test"],
            ["git", "config", "user.email", "test@example.invalid"],
            ["git", "config", "commit.gpgsign", "false"],
        ):
            subprocess.run(cmd, cwd=repo, check=True, capture_output=True)
        (repo / "README.md").write_text("# Demo\n", encoding="utf-8")
        subprocess.run(["git", "add", "."], cwd=repo, check=True, capture_output=True)
        subprocess.run(["git", "commit", "-qm", "init"], cwd=repo, check=True, capture_output=True)
        return repo

    def test_wave1_warmup_worktree_and_cleanup_links(self):
        repo = self._init_git_repo("warm-repo")
        nm = repo / "node_modules" / "pkg"
        nm.mkdir(parents=True)
        (nm / "index.js").write_text("module.exports = 42;\n", encoding="utf-8")
        (repo / ".gitignore").write_text("node_modules/\n", encoding="utf-8")
        subprocess.run(["git", "add", ".gitignore"], cwd=repo, check=True, capture_output=True)
        subprocess.run(["git", "commit", "-qm", "ignore node_modules"], cwd=repo, check=True, capture_output=True)
        base_sha = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=repo, check=True, capture_output=True, text=True
        ).stdout.strip()

        wt_sym, br_sym = self.dispatch.create_worktree(str(repo), "warm-sym", base_sha)
        (wt_sym / "README.md").unlink()  # remove tracked file in worktree to verify ls-files tracked guard
        run_sym = self.dispatch.RUNS_DIR / "warm-sym"
        run_sym.mkdir(parents=True, exist_ok=True)
        rep_sym = self.dispatch.warmup_worktree(str(repo), wt_sym, run_sym, mode="symlink", paths=["node_modules", "README.md", "../outside"])
        self.assertEqual(rep_sym["mode"], "symlink")
        self.assertTrue(any(item["path"] == "node_modules" and item["strategy"] in ("symlink", "junction") for item in rep_sym["warmed"]))
        self.assertTrue((run_sym / "warmup.json").is_file())
        self.assertTrue((wt_sym / "node_modules" / "pkg" / "index.js").exists())
        self.assertTrue(any(item["path"] == "README.md" and item["reason"] == "tracked" for item in rep_sym["skipped"]))
        subprocess.run(["git", "checkout", "--", "README.md"], cwd=wt_sym, check=True, capture_output=True)

        self.dispatch.cleanup_warmup_links(str(wt_sym), str(run_sym))
        self.assertFalse((wt_sym / "node_modules").exists())
        self.assertFalse((wt_sym / "node_modules").is_symlink())
        self.assertTrue((repo / "node_modules" / "pkg" / "index.js").is_file())
        self.dispatch.remove_worktree(str(repo), str(wt_sym), br_sym, delete_branch=True, run_dir=str(run_sym))

        wt_off, br_off = self.dispatch.create_worktree(str(repo), "warm-off", base_sha)
        run_off = self.dispatch.RUNS_DIR / "warm-off"
        run_off.mkdir(parents=True, exist_ok=True)
        rep_off = self.dispatch.warmup_worktree(str(repo), wt_off, run_off, mode="off")
        self.assertEqual(rep_off["warmed"], [])
        self.assertFalse((run_off / "warmup.json").exists())
        self.dispatch.remove_worktree(str(repo), str(wt_off), br_off, delete_branch=True, run_dir=str(run_off))

    def test_wave1_idle_timeout_and_soft_timeout_warning(self):
        ev_idle = self.root / "idle-events.jsonl"
        rc, _out, err, timed_out = self.dispatch.run_subprocess_with_timeout(
            [sys.executable, "-c", "import time; print('hello', flush=True); time.sleep(10)"],
            cwd=self.root,
            stdin_text="",
            timeout=15,
            idle_timeout=1,
            stdout_log_path=ev_idle,
        )
        self.assertEqual(rc, 125)
        self.assertTrue(timed_out)
        self.assertIn("idle", err.lower())
        self.assertIn("dispatcher.idle_timeout", ev_idle.read_text(encoding="utf-8"))

        # Soft timeout emits dispatcher.soft_timeout_warning when timeout >= 30 and ratio reached
        ev_soft = self.root / "soft-events.jsonl"
        rc2, _out2, _err2, timed_out2 = self.dispatch.run_subprocess_with_timeout(
            [sys.executable, "-c", "import time; time.sleep(1.5)"],
            cwd=self.root,
            stdin_text="",
            timeout=30,
            idle_timeout=0,
            soft_timeout_ratio=0.01,
            stdout_log_path=ev_soft,
        )
        self.assertEqual(rc2, 0)
        self.assertFalse(timed_out2)
        self.assertIn("dispatcher.soft_timeout_warning", ev_soft.read_text(encoding="utf-8"))

    def test_wave1_service_tier_and_adversarial_review(self):
        repo = self._init_git_repo("tier-repo")
        res_fast = self.cli(
            "run", "--cwd", str(repo), "--isolation", "inplace",
            "--service-tier", "fast", "--dry-run", "--prompt", "Implement helper",
        )
        self.assertEqual(res_fast["service_tier"], "priority")
        self.assertIn('service_tier="priority"', res_fast["command"])

        res_rev = self.cli(
            "review", "--cwd", str(repo), "--adversarial",
            "--service-tier", "fast", "--dry-run",
        )
        self.assertEqual(res_rev["sandbox"], "read-only")
        self.assertIn('service_tier="priority"', res_rev["command"])
        prompt_text = self.dispatch.build_worker_prompt("Do work", sandbox="workspace-write", timeout_sec=300)
        self.assertIn("240s", prompt_text)

    def test_classify_difficulty_word_boundaries_prevent_false_downgrades(self):
        classify = self.dispatch.classify_difficulty
        long_pad = " " + ("details " * 25)
        # 'information' contains 'format' as a substring, must NOT misclassify as low
        diff_info, _ = classify("Fetch user information and persist the checkout receipt" + long_pad)
        self.assertEqual(diff_info, "medium")
        # 'uncomment' / 'commentary' contain 'comment', must NOT misclassify as low
        diff_comment, _ = classify("Uncomment the retry loop and keep commentary accurate" + long_pad)
        self.assertEqual(diff_comment, "medium")
        # Actual low/hard/extreme keywords and inflections still match accurately
        self.assertEqual(classify("Format the JSON config file" + long_pad)[0], "low")
        self.assertEqual(classify("Fix typos in README" + long_pad)[0], "low")
        self.assertEqual(classify("Refactoring the billing pipeline" + long_pad)[0], "hard")
        self.assertEqual(classify("Investigate race condition in worker lock")[0], "extreme")

    def test_parse_codex_events_accumulates_multiturn_usage_and_camel_case(self):
        events = "\n".join([
            json.dumps({"type": "thread.started", "thread_id": "th-multi"}),
            json.dumps({"type": "item.completed", "item": {"type": "agentMessage", "text": "Intermediate reply"}}),
            json.dumps({"type": "turn.completed", "usage": {"input_tokens": 100, "output_tokens": 20, "total_tokens": 120}}),
            json.dumps({"type": "item.completed", "item": {"type": "agentMessage", "text": "Final camelCase reply"}}),
            json.dumps({"type": "turn.completed", "usage": {"input_tokens": 250, "output_tokens": 50, "total_tokens": 300}}),
        ])
        parsed = self.dispatch.parse_codex_events(events)
        self.assertEqual(parsed["session_id"], "th-multi")
        self.assertEqual(parsed["last_agent_text"], "Final camelCase reply")
        self.assertEqual(parsed["usage"]["input_tokens"], 350)
        self.assertEqual(parsed["usage"]["output_tokens"], 70)
        self.assertEqual(parsed["usage"]["total_tokens"], 420)

    def test_inspect_git_committed_unborn_and_non_git(self):
        repo = self._init_git_repo("git-single-call")
        info = self.dispatch.inspect_git(repo)
        self.assertTrue(info["is_git_repo"])
        self.assertEqual(pathlib.Path(info["repo_root"]).resolve(), repo.resolve())
        self.assertRegex(info["head_sha"], r"^[0-9a-f]{40,64}$")
        self.assertTrue(bool(info["branch"]))

        unborn = self.root / "unborn-repo"
        unborn.mkdir()
        subprocess.run(["git", "-C", str(unborn), "init", "-b", "main"], check=True, capture_output=True)
        unborn_info = self.dispatch.inspect_git(unborn)
        self.assertTrue(unborn_info["is_git_repo"])
        self.assertIsNone(unborn_info["head_sha"])
        self.assertEqual(unborn_info["branch"], "main")

        plain = self.root / "plain-dir"
        plain.mkdir()
        plain_info = self.dispatch.inspect_git(plain)
        self.assertFalse(plain_info["is_git_repo"])


if __name__ == "__main__":
    unittest.main()
