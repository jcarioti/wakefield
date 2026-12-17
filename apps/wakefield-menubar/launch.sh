#!/usr/bin/env bash
set -u -o pipefail

# launchd starts this at login. By default ChatGPT owns its local app-server.
# In shared mode both ChatGPT and Wakefield connect to the managed daemon.
MENU_BAR_EXECUTABLE="$1"
CODEX_PATH="$2"
CODEX_APP="$3"

if [[ -d "$CODEX_APP" ]]; then
  if [[ "${4:-}" == "--shared-codex-app-server" ]]; then
    BUNDLED_CODEX="$CODEX_APP/Contents/Resources/codex-cli/bin/codex"
    [[ ! -x "$BUNDLED_CODEX" ]] || CODEX_PATH="$BUNDLED_CODEX"
    CODEX_CONTROL_SOCKET="${CODEX_HOME:-$HOME/.codex}/app-server-control/app-server-control.sock"
    CODEX_DESKTOP_ENDPOINT="ws+unix://localhost${CODEX_CONTROL_SOCKET}:/rpc"
    if "$CODEX_PATH" app-server daemon start; then
      /bin/launchctl setenv CODEX_APP_SERVER_WS_URL "$CODEX_DESKTOP_ENDPOINT"
      /usr/bin/open -gj "$CODEX_APP" --env "CODEX_APP_SERVER_WS_URL=$CODEX_DESKTOP_ENDPOINT"
    fi
  else
    /usr/bin/open -gj "$CODEX_APP"
  fi
fi

exec "$MENU_BAR_EXECUTABLE"
