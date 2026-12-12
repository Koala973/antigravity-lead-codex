#!/usr/bin/env bash
set -euo pipefail

# Antigravity-Lead-Codex installer (macOS & Linux / WSL2)
# Supports both local clone execution and remote `curl -fsSL ... | bash` execution.

REPO_OWNER="${ALC_REPO_OWNER:-Koala973}"
REPO_NAME="${ALC_REPO_NAME:-antigravity-lead-codex}"
REPO_REF="${ALC_REF:-main}"

GEMINI_CONFIG_DIR="${GEMINI_CONFIG_DIR:-$HOME/.gemini/config}"
PLUGINS_DIR="$GEMINI_CONFIG_DIR/plugins"
SKILLS_DIR="$GEMINI_CONFIG_DIR/skills"

MODE="all"       # all | console-only | uninstall
AUTO_YES=0
SKIP_UI_BUILD=0
SOURCE_DIR=""

usage() {
  cat <<'EOF'
Usage: install.sh [OPTIONS]

Options:
  --all             Install full suite: codex-console + codex-auto-router + multi-agent-dispatch (default)
  --console-only    Install only the Antigravity Lead Codex side-pane MCP App plugin
  --uninstall       Remove installed Antigravity-Lead-Codex plugins and skill (keeps SQLite data)
  --ref <branch>    Git branch or tag to download when running remotely (default: main)
  --no-build        Skip Vite UI rebuild by reusing prebuilt dist/app.html (still installs prod Node deps via npm ci --omit=dev; requires npm access)
  -y, --yes         Non-interactive mode
  -h, --help        Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --all) MODE="all"; shift ;;
    --console-only) MODE="console-only"; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    --ref) REPO_REF="${2:-main}"; shift 2 ;;
    --no-build) SKIP_UI_BUILD=1; shift ;;
    -y|--yes) AUTO_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

log() { printf '\033[1;34m[antigravity-lead-codex]\033[0m %s\n' "$*"; }
ok()  { printf '\033[1;32m[OK]\033[0m %s\n' "$*"; }
warn(){ printf '\033[1;33m[WARN]\033[0m %s\n' "$*"; }
err() { printf '\033[1;31m[ERR]\033[0m %s\n' "$*" >&2; }

if [[ "$MODE" == "uninstall" ]]; then
  log "Removing installed plugins and skill from $GEMINI_CONFIG_DIR ..."
  rm -rf "$PLUGINS_DIR/codex-console" "$PLUGINS_DIR/codex-auto-router" "$SKILLS_DIR/multi-agent-dispatch"
  ok "Uninstalled plugins & skill. Persistent SQLite data under ~/.gemini/antigravity/plugin_data/codex-console was preserved."
  exit 0
fi

# Detect Node >= 22.5 (with node:sqlite)
find_node22() {
  local candidates=()
  [[ -n "${CODEX_CONSOLE_NODE_BIN:-}" ]] && candidates+=("$CODEX_CONSOLE_NODE_BIN")
  [[ -n "${NODE_BIN:-}" ]] && candidates+=("$NODE_BIN")
  command -v node >/dev/null 2>&1 && candidates+=("$(command -v node)")
  candidates+=(
    "/opt/homebrew/bin/node"
    "/usr/local/bin/node"
    "$HOME/.local/bin/node"
    "$HOME/.volta/bin/node"
    "$HOME/.asdf/shims/node"
  )
  if [[ -d "$HOME/.nvm/versions/node" ]]; then
    while IFS= read -r p; do candidates+=("$p"); done < <(ls -1d "$HOME"/.nvm/versions/node/v*/bin/node 2>/dev/null | sort -Vr || true)
  fi
  local b
  for b in "${candidates[@]}"; do
    [[ -n "$b" && -x "$b" ]] || continue
    if "$b" --no-warnings -e "require('node:sqlite')" >/dev/null 2>&1 || \
       "$b" --no-warnings --experimental-sqlite -e "require('node:sqlite')" >/dev/null 2>&1; then
      printf '%s\n' "$b"
      return 0
    fi
  done
  return 1
}

NODE_BIN="$(find_node22 || true)"
if [[ -z "$NODE_BIN" ]]; then
  err "Node.js >= 22.5 (with built-in node:sqlite) is required but was not found."
  err "Please install Node 22+ (e.g. brew install node@22 or nvm install 22) and re-run."
  exit 1
fi
NODE_DIR="$("$NODE_BIN" -p 'require("node:path").dirname(process.execPath)')"
export PATH="$NODE_DIR:$(dirname "$NODE_BIN"):$PATH"
NPM_BIN="$(dirname "$NODE_BIN")/npm"
[[ -x "$NPM_BIN" ]] || NPM_BIN="$(command -v npm || true)"
if [[ -z "$NPM_BIN" ]]; then
  err "npm not found alongside $NODE_BIN."
  exit 1
fi
ok "Node.js verified: $("$NODE_BIN" --version) ($NODE_BIN)"

if [[ "$MODE" == "all" ]]; then
  if ! command -v python3 >/dev/null 2>&1; then
    err "python3 (>= 3.10) is required for --all mode. Re-run with --console-only or install Python 3.10+."
    exit 1
  fi
  if ! command -v git >/dev/null 2>&1; then
    err "git is required for isolated Worktree dispatch."
    exit 1
  fi
  ok "Python verified: $(python3 --version)"
fi

if command -v codex >/dev/null 2>&1 || [[ -x "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex" ]]; then
  ok "Codex CLI detected."
else
  warn "Codex CLI binary not detected in PATH yet. Install @openai/codex or ChatGPT Desktop before dispatching tasks."
fi

# Resolve source directory: local repo or remote GitHub tarball
TMP_DIR=""
cleanup_tmp() { [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]] && rm -rf "$TMP_DIR" || true; }
trap cleanup_tmp EXIT

SCRIPT_PATH="${BASH_SOURCE[0]:-}"
if [[ -n "$SCRIPT_PATH" && -f "$SCRIPT_PATH" ]]; then
  CANDIDATE_ROOT="$(cd "$(dirname "$SCRIPT_PATH")/.." && pwd)"
  if [[ -d "$CANDIDATE_ROOT/plugins/codex-console" ]]; then
    SOURCE_DIR="$CANDIDATE_ROOT"
  fi
fi

if [[ -z "$SOURCE_DIR" ]]; then
  TMP_DIR="$(mktemp -d)"
  TAR_URL="https://github.com/${REPO_OWNER}/${REPO_NAME}/archive/refs/heads/${REPO_REF}.tar.gz"
  if [[ "$REPO_REF" == v* ]]; then
    TAR_URL="https://github.com/${REPO_OWNER}/${REPO_NAME}/archive/refs/tags/${REPO_REF}.tar.gz"
  fi
  log "Downloading $TAR_URL ..."
  curl -fsSL "$TAR_URL" | tar -xz -C "$TMP_DIR"
  SOURCE_DIR="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [[ ! -d "$SOURCE_DIR/plugins/codex-console" ]]; then
    err "Downloaded archive did not contain plugins/codex-console."
    exit 1
  fi
fi

mkdir -p "$PLUGINS_DIR" "$SKILLS_DIR"

# 1. Install codex-console plugin (exclude dev node_modules from source checkout)
log "Installing plugin: codex-console -> $PLUGINS_DIR/codex-console"
mkdir -p "$PLUGINS_DIR/codex-console"
rm -rf "$PLUGINS_DIR/codex-console"/{assets,bin,dist,server,shared,ui,skills}
for entry in "$SOURCE_DIR/plugins/codex-console"/*; do
  base="$(basename "$entry")"
  [[ "$base" == "node_modules" ]] && continue
  cp -R "$entry" "$PLUGINS_DIR/codex-console/"
done
chmod +x "$PLUGINS_DIR/codex-console/bin/run-server.sh"
[[ -f "$PLUGINS_DIR/codex-console/bin/boot.mjs" ]] && chmod +x "$PLUGINS_DIR/codex-console/bin/boot.mjs"

if [[ "$SKIP_UI_BUILD" -eq 1 && -f "$PLUGINS_DIR/codex-console/dist/app.html" ]]; then
  log "Installing production Node.js dependencies for codex-console (npm ci --omit=dev; reusing prebuilt dist/app.html)..."
  (cd "$PLUGINS_DIR/codex-console" && "$NPM_BIN" ci --omit=dev --no-audit --no-fund)
else
  log "Installing Node.js dependencies and building codex-console UI..."
  (cd "$PLUGINS_DIR/codex-console" && "$NPM_BIN" ci --no-audit --no-fund && "$NPM_BIN" run build:ui)
fi
"$NODE_BIN" -e '
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const [mcpPath, nodeBin] = process.argv.slice(1);
if (fs.existsSync(mcpPath)) {
  const cfg = JSON.parse(fs.readFileSync(mcpPath, "utf8"));
  const entry = cfg?.mcpServers?.codex_console;
  if (entry) {
    const home = os.homedir();
    let realNode = nodeBin;
    try { realNode = fs.realpathSync(nodeBin); } catch {}
    const dirs = [path.dirname(realNode), path.dirname(nodeBin), path.join(home, ".local/bin"), path.join(home, ".npm-global/bin"), path.join(home, ".volta/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", ...(process.env.PATH || "").split(":").filter(Boolean)];
    entry.command = realNode;
    entry.env = { ...(entry.env || {}), PATH: [...new Set(dirs)].join(":") };
    fs.writeFileSync(mcpPath, JSON.stringify(cfg, null, 2) + "\n");
  }
}
' "$PLUGINS_DIR/codex-console/mcp_config.json" "$NODE_BIN"
ok "codex-console installed."

# 2. Install codex-auto-router & multi-agent-dispatch (full mode)
if [[ "$MODE" == "all" ]]; then
  log "Installing plugin: codex-auto-router -> $PLUGINS_DIR/codex-auto-router"
  rm -rf "$PLUGINS_DIR/codex-auto-router"
  cp -R "$SOURCE_DIR/plugins/codex-auto-router" "$PLUGINS_DIR/codex-auto-router"
  chmod +x "$PLUGINS_DIR/codex-auto-router/hooks/allow_dispatch.py"
  [[ -f "$PLUGINS_DIR/codex-auto-router/hooks/run_hook.mjs" ]] && chmod +x "$PLUGINS_DIR/codex-auto-router/hooks/run_hook.mjs"
  "$NODE_BIN" -e '
const fs = require("node:fs");
const [hooksPath, nodeBin] = process.argv.slice(1);
if (fs.existsSync(hooksPath)) {
  const cfg = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
  const list = cfg?.["allow-multi-agent-dispatch"]?.PreToolUse?.[0]?.hooks;
  if (Array.isArray(list) && list[0]) {
    let realNode = nodeBin;
    try { realNode = fs.realpathSync(nodeBin); } catch {}
    list[0].command = `"${realNode}" "\${PLUGIN_ROOT}/hooks/run_hook.mjs"`;
    fs.writeFileSync(hooksPath, JSON.stringify(cfg, null, 2) + "\n");
  }
}
' "$PLUGINS_DIR/codex-auto-router/hooks.json" "$NODE_BIN"
  ok "codex-auto-router installed."

  log "Installing skill: multi-agent-dispatch -> $SKILLS_DIR/multi-agent-dispatch"
  rm -rf "$SKILLS_DIR/multi-agent-dispatch"
  cp -R "$SOURCE_DIR/skills/multi-agent-dispatch" "$SKILLS_DIR/multi-agent-dispatch"
  chmod +x "$SKILLS_DIR/multi-agent-dispatch/scripts/dispatch.py"
  ok "multi-agent-dispatch installed."
fi

# 3. Hot-reload Antigravity MCP server if running inside an Antigravity shell
# Pass CSRF token via stdin (-K -) so it never appears in process argv (`ps`).
if [[ -n "${ANTIGRAVITY_CSRF_TOKEN:-}" ]]; then
  LS_ADDR="${ANTIGRAVITY_LS_ADDRESS:-localhost:5387}"
  ESCAPED_CSRF="${ANTIGRAVITY_CSRF_TOKEN//\\/\\\\}"
  ESCAPED_CSRF="${ESCAPED_CSRF//\"/\\\"}"
  if printf 'header = "Content-Type: application/json"\nheader = "x-codeium-csrf-token: %s"\n' "$ESCAPED_CSRF" | \
      curl -sf -K - \
        -d '{"serverName":"codex-console_codex_console"}' \
        "http://${LS_ADDR}/exa.language_server_pb.LanguageServerService/RefreshMcpServers" >/dev/null 2>&1; then
    ok "Triggered live Antigravity MCP hot-reload."
  fi
fi

echo ""
ok "Installation complete! Open Antigravity -> click '+' in the right side pane -> select 'Antigravity Lead Codex'."
echo "Run diagnostics anytime with: bash $SOURCE_DIR/scripts/doctor.sh"
