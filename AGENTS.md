# Repository Invariants

- Rebuild single-file UI after editing `plugins/codex-console/ui/` or `shared/`: `npm --prefix plugins/codex-console run build:ui`.
- Keep English (`en`) as source literals; register UI strings in `plugins/codex-console/shared/i18n.mjs` and server strings in `shared/server-zh.mjs`.
- Keep `plugins/codex-auto-router/hooks/run_hook.mjs` and `allow_dispatch.py` in exact behavioral parity.
- Verify changes: `node --test tests/test-*.mjs && python3 -m unittest tests/test_dispatch.py`.
