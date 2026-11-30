#!/bin/sh
set -eu

label="com.joel.session-recall-mcp"
wrapper="$HOME/.local/libexec/session-recall-mcp-http"
secret_name="session_recall_mcp_bearer_token"
platform=$(uname -s)
case "$platform" in
  Darwin)
    service_file="$HOME/Library/LaunchAgents/$label.plist"
    logs="$HOME/.joelclaw/logs"
    domain="gui/$(id -u)"
    platform_path=":\$HOME/.local/share/fnm/aliases/default/bin:/opt/homebrew/bin"
    ;;
  Linux)
    unit="$label.service"
    service_file="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$unit"
    platform_path=":\$HOME/.local/share/mise/shims"
    ;;
  *)
    printf 'session recall MCP: unsupported platform %s; use macOS or Linux with user systemd\n' "$platform" >&2
    exit 1
    ;;
esac

service_ready() {
  if [ "$platform" = Linux ] && ! systemctl --user show-environment >/dev/null; then
    printf 'session recall MCP: no reachable user systemd manager; run from the user session of the service account\n' >&2
    return 1
  fi
}

service_running() {
  if [ "$platform" = Darwin ]; then
    launchctl print "$domain/$label" >/dev/null 2>&1
  else
    systemctl --user is-active --quiet "$unit"
  fi
}

service_stop() {
  if [ "$platform" = Darwin ]; then
    launchctl bootout "$domain/$label" >/dev/null 2>&1 || true
    attempt=0
    while service_running; do
      if [ "$attempt" -ge 20 ]; then return 1; fi
      attempt=$((attempt + 1))
      sleep 0.1
    done
  else
    systemctl --user stop "$unit"
  fi
}

service_reload() {
  if [ "$platform" = Linux ]; then systemctl --user daemon-reload; fi
}

service_start() {
  if [ "$platform" = Darwin ]; then
    launchctl bootstrap "$domain" "$service_file"
  else
    systemctl --user start "$unit"
  fi
}

shell_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

render_wrapper() {
  r_node_bin=$(shell_quote "$1")
  r_secrets_bin=$(shell_quote "$2")
  r_server_source=$(shell_quote "$3")
  cat <<EOF
#!/bin/sh
set -eu
if [ ! -f $r_server_source ] || [ ! -x $r_node_bin ]; then
  printf 'session recall MCP: missing server or node; re-run install-executor-memory-service.sh install <release-root>\\n' >&2
  exit 78
fi
TOKEN="\$($r_secrets_bin lease "$secret_name" --ttl 24h)"
exec env NODE_ENV=production PATH="\$HOME/.local/bin$platform_path:\${PATH:+\$PATH:}/usr/local/bin:/usr/bin:/bin" SESSION_RECALL_MCP_TOKEN="\$TOKEN" SESSION_RECALL_MCP_PORT=4792 $r_node_bin $r_server_source
EOF
}

render_service() {
  if [ "$platform" = Darwin ]; then
    cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array><string>$wrapper</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$logs/session-recall-mcp.log</string>
  <key>StandardErrorPath</key><string>$logs/session-recall-mcp.error.log</string>
</dict>
</plist>
EOF
  else
    cat <<'EOF'
[Unit]
Description=Session recall MCP HTTP service

[Service]
ExecStart="%h/.local/libexec/session-recall-mcp-http"
Restart=on-failure
RestartSec=60s
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
EOF
  fi
}

case "${1:-}" in
  install)
    service_ready
    release_root=$(CDPATH='' cd -- "${2:-$(dirname -- "$0")/..}" && pwd)
    node_bin=${NODE_BIN:-$(command -v node)}
    secrets_bin=${SECRETS_BIN:-$(command -v secrets)}
    curl_bin=${CURL_BIN:-$(command -v curl)}
    server_source="$release_root/session-reader/mcp-http-server.ts"
    wrapper_stage="$wrapper.new.$$"
    service_stage="$service_file.new.$$"
    wrapper_backup="$wrapper.backup.$$"
    service_backup="$service_file.backup.$$"
    old_wrapper=false
    old_service=false
    old_running=false
    old_enabled=false
    start_attempted=false
    enable_attempted=false
    rollback_needed=false

    restore_service() {
      restore_status=0
      if [ "$start_attempted" = true ]; then service_stop || restore_status=1; fi
      if [ "$enable_attempted" = true ] && [ "$old_enabled" = false ]; then
        systemctl --user disable "$unit" || restore_status=1
      fi
      if [ "$old_wrapper" = true ]; then mv "$wrapper_backup" "$wrapper" || restore_status=1; else rm -f "$wrapper" || restore_status=1; fi
      if [ "$old_service" = true ]; then mv "$service_backup" "$service_file" || restore_status=1; else rm -f "$service_file" || restore_status=1; fi
      service_reload || restore_status=1
      if [ "$old_running" = true ]; then service_start || restore_status=1; fi
      return "$restore_status"
    }

    finish() {
      status=$?
      trap - EXIT
      rm -f "$wrapper_stage" "$service_stage"
      if [ "$rollback_needed" = true ] && ! restore_service; then
        printf 'session recall MCP: rollback incomplete; inspect user service state and backups %s and %s\n' "$wrapper_backup" "$service_backup" >&2
        exit 1
      fi
      rm -f "$wrapper_backup" "$service_backup"
      exit "$status"
    }
    trap finish EXIT
    trap 'exit 1' HUP INT TERM

    test -f "$server_source"
    token=$("$secrets_bin" lease "$secret_name" --ttl 1m)
    token_bytes=$(printf %s "$token" | wc -c | tr -d ' ')
    unset token
    if [ "$token_bytes" -lt 32 ]; then
      printf 'agent-secrets entry %s must contain at least 32 bytes\n' "$secret_name" >&2
      exit 1
    fi

    "$node_bin" --input-type=module -e \
      'import { pathToFileURL } from "node:url"; const source = process.argv[1]; process.argv[1] = "installer-validation"; await import(pathToFileURL(source).href)' \
      "$server_source"

    mkdir -p "$(dirname "$wrapper")" "$(dirname "$service_file")"
    if [ "$platform" = Darwin ]; then mkdir -p "$logs"; fi
    render_wrapper "$node_bin" "$secrets_bin" "$server_source" >"$wrapper_stage"
    chmod 700 "$wrapper_stage"
    render_service >"$service_stage"
    if [ "$platform" = Darwin ]; then plutil -lint "$service_stage" >/dev/null; fi

    if [ -f "$wrapper" ]; then cp -p "$wrapper" "$wrapper_backup"; old_wrapper=true; fi
    if [ -f "$service_file" ]; then cp -p "$service_file" "$service_backup"; old_service=true; fi
    if service_running; then old_running=true; fi
    if [ "$platform" = Linux ] && systemctl --user is-enabled --quiet "$unit"; then old_enabled=true; fi

    if [ "$old_running" = true ] || [ "$old_service" = true ]; then
      if ! service_stop; then
        printf 'session recall MCP did not stop before activation; existing files were not changed\n' >&2
        exit 1
      fi
    fi
    rollback_needed=true
    mv "$wrapper_stage" "$wrapper"
    mv "$service_stage" "$service_file"
    service_reload

    activation_ok=false
    start_attempted=true
    if service_start; then
      attempt=0
      while [ "$attempt" -lt 60 ]; do
        if service_running && "$curl_bin" --fail --silent --max-time 1 \
          http://127.0.0.1:4792/healthz >/dev/null; then
          activation_ok=true
          break
        fi
        attempt=$((attempt + 1))
        sleep 0.25
      done
    fi

    if [ "$activation_ok" != true ]; then
      printf 'session recall MCP activation failed; restoring previous service\n' >&2
      exit 1
    fi

    if [ "$platform" = Linux ] && [ "$old_enabled" = false ]; then
      enable_attempted=true
      systemctl --user enable "$unit"
    fi
    rollback_needed=false
    ;;
  render-wrapper)
    render_wrapper "${NODE_BIN:-$(command -v node)}" "${SECRETS_BIN:-$(command -v secrets)}" "${2:?release root}/session-reader/mcp-http-server.ts"
    ;;
  uninstall)
    service_ready
    if [ -f "$service_file" ]; then
      if [ "$platform" = Linux ]; then
        systemctl --user disable --now "$unit"
      else
        service_stop
      fi
    fi
    rm -f "$service_file" "$wrapper"
    service_reload
    ;;
  *)
    printf 'usage: %s install|uninstall|render-wrapper [release-root]\n' "$0" >&2
    exit 2
    ;;
esac
