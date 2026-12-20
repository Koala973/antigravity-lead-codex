#!/usr/bin/env bash
set -euo pipefail

# Antigravity-Lead-Codex installer (macOS & Linux / WSL2)
# Supports both local clone execution and remote `curl -fsSL ... | bash` execution.

REPO_OWNER="${ALC_REPO_OWNER:-Koala973}"
REPO_NAME="${ALC_REPO_NAME:-antigravity-lead-codex}"
REPO_REF="${ALC_REF:-}"

GEMINI_CONFIG_DIR="${GEMINI_CONFIG_DIR:-$HOME/.gemini/config}"
PLUGINS_DIR="$GEMINI_CONFIG_DIR/plugins"
SKILLS_DIR="$GEMINI_CONFIG_DIR/skills"

MODE="all"       # all | console-only | uninstall
AUTO_YES=0
SKIP_UI_BUILD=0
SOURCE_DIR="${ALC_SOURCE_DIR:-}"
INSTALLER=""

usage() {
  cat <<'EOF'
Usage: install.sh [OPTIONS]

Options:
  --all             Install full suite: codex-console + codex-auto-router + multi-agent-dispatch (default)
  --console-only    Install only the Antigravity Lead Codex side-pane MCP App plugin
  --uninstall       Remove installed Antigravity-Lead-Codex plugins and skill (keeps SQLite data)
  --ref <branch>    Download this Git branch or version tag instead of using local sources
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
    --ref) REPO_REF="${2:?--ref requires a branch or tag}"; shift 2 ;;
    --no-build) SKIP_UI_BUILD=1; shift ;;
    -y|--yes) AUTO_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

log() { printf '\033[1;34m[antigravity-lead-codex]\033[0m %s\n' "$*"; }
ok()  { printf '\033[1;32m[OK]\033[0m %s\n' "$*"; }
err() { printf '\033[1;31m[ERR]\033[0m %s\n' "$*" >&2; }

if [[ "$MODE" == "uninstall" ]]; then
  # Keep standalone uninstall available without Node or a network connection.
  LOCK="$GEMINI_CONFIG_DIR/.alc-install.lock"
  mkdir -p "$GEMINI_CONFIG_DIR"
  if ! mkdir "$LOCK" 2>/dev/null; then
    STALE_FILES=("$LOCK"/pid-*)
    if [[ ${#STALE_FILES[@]} -eq 1 && -e "${STALE_FILES[0]}" ]]; then
      OLD_PID="${STALE_FILES[0]##*/pid-}"
      if [[ "$OLD_PID" =~ ^[1-9][0-9]*$ ]] && ! kill -0 "$OLD_PID" 2>/dev/null; then
        mv "${STALE_FILES[0]}" "$LOCK/pid-$$" 2>/dev/null || { err "Cannot acquire installation lock at $LOCK."; exit 1; }
      else
        err "Cannot acquire installation lock at $LOCK."
        exit 1
      fi
    else
      err "Cannot acquire installation lock at $LOCK."
      exit 1
    fi
  else
    : > "$LOCK/pid-$$"
  fi
  trap 'rm -f "$LOCK/pid-$$"; rmdir "$LOCK" 2>/dev/null || true' EXIT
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

# Resolve source directory: local repo or remote GitHub tarball
TMP_DIR=""
cleanup_tmp() { [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]] && rm -rf "$TMP_DIR" || true; }
trap cleanup_tmp EXIT

SCRIPT_PATH="${BASH_SOURCE[0]:-}"
if [[ -n "$SCRIPT_PATH" && -f "$SCRIPT_PATH" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"
  if [[ -f "$SCRIPT_DIR/install.mjs" ]]; then
    INSTALLER="$SCRIPT_DIR/install.mjs"
  fi
  CANDIDATE_ROOT="$(dirname "$SCRIPT_DIR")"
  if [[ -z "$SOURCE_DIR" && -d "$CANDIDATE_ROOT/plugins/codex-console" ]]; then
    SOURCE_DIR="$CANDIDATE_ROOT"
  fi
fi

if [[ -n "$REPO_REF" || -z "$SOURCE_DIR" ]]; then
  REPO_REF="${REPO_REF:-main}"
  TMP_DIR="$(mktemp -d)"
  mkdir "$TMP_DIR/archive"
  TAR_URL="https://github.com/${REPO_OWNER}/${REPO_NAME}/archive/refs/heads/${REPO_REF}.tar.gz"
  if [[ "$REPO_REF" == v* ]]; then
    TAR_URL="https://github.com/${REPO_OWNER}/${REPO_NAME}/archive/refs/tags/${REPO_REF}.tar.gz"
  fi
  log "Downloading $TAR_URL ..."
  curl -fsSL "$TAR_URL" | tar -xz -C "$TMP_DIR/archive" --strip-components=1
  SOURCE_DIR="$TMP_DIR/archive"
fi
if [[ ! -d "$SOURCE_DIR/plugins/codex-console" ]]; then
  err "Cannot install ${REPO_REF:-$SOURCE_DIR}: missing plugins/codex-console. Select a newer ref."
  exit 1
fi

# An older ref may have no installer or one that overwrites the live plugins.
if [[ -z "$INSTALLER" ]]; then
  if [[ -f "$SOURCE_DIR/scripts/install.mjs" ]] && grep -q 'ALC_SOURCE_DIR' "$SOURCE_DIR/scripts/install.mjs"; then
    INSTALLER="$SOURCE_DIR/scripts/install.mjs"
  else
    if [[ -z "$TMP_DIR" ]]; then TMP_DIR="$(mktemp -d)"; fi
    INSTALLER="$TMP_DIR/install.mjs"
    curl -fsSL "https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main/scripts/install.mjs" > "$INSTALLER"
  fi
fi

# Share staging and rollback with Windows. Only the shell performs the refresh below.
args=("--$MODE")
if [[ "$SKIP_UI_BUILD" -eq 1 ]]; then args+=(--no-build); fi
if [[ "$AUTO_YES" -eq 1 ]]; then args+=(--yes); fi
GEMINI_CONFIG_DIR="$GEMINI_CONFIG_DIR" ANTIGRAVITY_CSRF_TOKEN="" ALC_SOURCE_DIR="$SOURCE_DIR" \
  "$NODE_BIN" "$INSTALLER" "${args[@]}"

# Hot-reload Antigravity MCP server if running inside an Antigravity shell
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
