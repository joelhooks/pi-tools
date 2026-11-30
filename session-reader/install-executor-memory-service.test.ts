import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const installer = join(
  dirname(fileURLToPath(import.meta.url)),
  "install-executor-memory-service.sh",
);

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "srm-wrapper-"));
  const calls = join(dir, "secrets-calls");
  const secrets = join(dir, "secrets");
  writeFileSync(
    secrets,
    `#!/bin/sh\necho "$@" >> '${calls}'\nprintf 0123456789abcdef0123456789abcdef\n`,
  );
  chmodSync(secrets, 0o755);
  const node = join(dir, "node");
  writeFileSync(node, `#!/bin/sh\necho "node $1"\n`);
  chmodSync(node, 0o755);
  const root = join(dir, "release 'with $special' chars");
  mkdirSync(join(root, "session-reader"), { recursive: true });
  return { dir, calls, secrets, node, root };
}

function renderWrapper(s: ReturnType<typeof scratch>): string {
  const rendered = spawnSync("sh", [installer, "render-wrapper", s.root], {
    env: { ...process.env, NODE_BIN: s.node, SECRETS_BIN: s.secrets },
    encoding: "utf8",
  });
  assert.equal(rendered.status, 0, rendered.stderr);
  const wrapper = join(s.dir, "wrapper");
  writeFileSync(wrapper, rendered.stdout);
  chmodSync(wrapper, 0o700);
  return wrapper;
}

describe("generated session recall wrapper", () => {
  test("exits 78 without leasing when the server is missing", () => {
    const s = scratch();
    const run = spawnSync(renderWrapper(s), { encoding: "utf8" });
    assert.equal(run.status, 78);
    assert.match(run.stderr, /missing server or node/);
    assert.equal(existsSync(s.calls), false);
  });

  test("leases once, then execs node on the server", () => {
    const s = scratch();
    const server = join(s.root, "session-reader", "mcp-http-server.ts");
    writeFileSync(server, "");
    const run = spawnSync(renderWrapper(s), { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), `node ${server}`);
    assert.deepEqual(readFileSync(s.calls, "utf8").trim().split("\n"), [
      "lease session_recall_mcp_bearer_token --ttl 24h",
    ]);
  });

});

function serviceFixture(platform: string) {
  const s = scratch();
  const home = join(s.dir, "home");
  const xdg = join(home, "config with spaces");
  const label = "com.joel.session-recall-mcp";
  const unit = join(xdg, "systemd", "user", `${label}.service`);
  const plist = join(home, "Library", "LaunchAgents", `${label}.plist`);
  const wrapper = join(home, ".local", "libexec", "session-recall-mcp-http");
  const log = join(s.dir, "service-calls");
  const active = join(s.dir, "active");
  const enabled = join(s.dir, "enabled");
  writeFileSync(join(s.root, "session-reader", "mcp-http-server.ts"), "");
  function mock(name: string, script: string) {
    writeFileSync(join(s.dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }
  mock("uname", `printf '%s\\n' '${platform}'`);
  mock("sleep", "exit 0");
  mock("curl", `echo health >> "$CALL_LOG"; test "\${FAIL_HEALTH:-0}" != 1`);
  mock("plutil", `echo "plutil $1" >> "$CALL_LOG"`);
  mock("launchctl", `echo "launchctl $1" >> "$CALL_LOG"
case "$1" in
  print) test -f "$ACTIVE" ;;
  bootout) rm -f "$ACTIVE" ;;
  bootstrap) touch "$ACTIVE" ;;
  *) exit 99 ;;
esac`);
  mock("systemctl", `echo "systemctl $*" >> "$CALL_LOG"
test "$1" = --user || exit 99
case "$2" in
  show-environment) test "\${NO_MANAGER:-0}" != 1 ;;
  is-active) test -f "$ACTIVE" ;;
  is-enabled) test -f "$ENABLED" ;;
  daemon-reload) : ;;
  start) touch "$ACTIVE" ;;
  stop) rm -f "$ACTIVE" ;;
  enable) touch "$ENABLED" ;;
  disable) rm -f "$ENABLED"; if [ "$3" = --now ]; then rm -f "$ACTIVE"; fi ;;
  *) exit 99 ;;
esac`);
  function run(action: string, extraEnv: NodeJS.ProcessEnv = {}) {
    return spawnSync("sh", [installer, action, s.root], {
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: xdg,
        PATH: `${s.dir}:${process.env.PATH}`,
        NODE_BIN: s.node,
        SECRETS_BIN: s.secrets,
        CURL_BIN: join(s.dir, "curl"),
        CALL_LOG: log,
        ACTIVE: active,
        ENABLED: enabled,
        ...extraEnv,
      },
      encoding: "utf8",
    });
  }
  return { ...s, unit, plist, wrapper, log, active, enabled, run };
}

describe("session recall service installer", () => {
  test("Linux installs under XDG_CONFIG_HOME, checks health, then enables; uninstall removes it", (t) => {
    const s = serviceFixture("Linux");
    t.after(() => rmSync(s.dir, { recursive: true, force: true }));
    const install = s.run("install");
    assert.equal(install.status, 0, install.stderr);
    assert.match(readFileSync(s.unit, "utf8"), /ExecStart="%h\/\.local\/libexec\/session-recall-mcp-http"/);
    assert.match(readFileSync(s.unit, "utf8"), /Restart=on-failure\nRestartSec=60s\nRestartPreventExitStatus=78/);
    assert.doesNotMatch(readFileSync(s.wrapper, "utf8"), /homebrew/);
    const calls = readFileSync(s.log, "utf8");
    assert.doesNotMatch(calls, /launchctl|plutil/);
    assert.match(calls, /systemctl --user daemon-reload\nsystemctl --user start .+\nsystemctl --user is-active .+\nhealth\nsystemctl --user enable /);
    const uninstall = s.run("uninstall");
    assert.equal(uninstall.status, 0, uninstall.stderr);
    for (const path of [s.unit, s.wrapper, s.active, s.enabled]) assert.equal(existsSync(path), false);
  });

  test("Linux restores the previous service and enabled state if health fails", (t) => {
    const s = serviceFixture("Linux");
    t.after(() => rmSync(s.dir, { recursive: true, force: true }));
    const install = s.run("install");
    assert.equal(install.status, 0, install.stderr);
    writeFileSync(s.wrapper, "previous wrapper\n");
    writeFileSync(s.unit, "previous unit\n");
    const failed = s.run("install", { FAIL_HEALTH: "1" });
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /restoring previous service/);
    assert.equal(readFileSync(s.wrapper, "utf8"), "previous wrapper\n");
    assert.equal(readFileSync(s.unit, "utf8"), "previous unit\n");
    assert.equal(existsSync(s.active), true);
    assert.equal(existsSync(s.enabled), true);
    assert.match(readFileSync(s.log, "utf8"), /systemctl --user stop .+\nsystemctl --user daemon-reload\nsystemctl --user start .+\n$/);
  });

  test("macOS installs a throttled LaunchAgent and uninstalls via launchctl only", (t) => {
    const s = serviceFixture("Darwin");
    t.after(() => rmSync(s.dir, { recursive: true, force: true }));
    const install = s.run("install");
    assert.equal(install.status, 0, install.stderr);
    assert.match(readFileSync(s.plist, "utf8"), /<key>ThrottleInterval<\/key><integer>60<\/integer>/);
    assert.match(readFileSync(s.wrapper, "utf8"), /homebrew/);
    const uninstall = s.run("uninstall");
    assert.equal(uninstall.status, 0, uninstall.stderr);
    assert.equal(existsSync(s.plist), false);
    assert.match(readFileSync(s.log, "utf8"), /launchctl bootstrap\nlaunchctl print\nhealth\nlaunchctl bootout/);
    assert.doesNotMatch(readFileSync(s.log, "utf8"), /systemctl/);
  });

  test("missing user manager and unsupported OS refuse before leasing or writing service files", (t) => {
    for (const platform of ["Linux", "FreeBSD"]) {
      const s = serviceFixture(platform);
      t.after(() => rmSync(s.dir, { recursive: true, force: true }));
      const run = s.run("install", { NO_MANAGER: "1" });
      assert.equal(run.status, 1, run.stderr);
      assert.match(run.stderr, /no reachable user systemd manager|unsupported platform/);
      for (const path of [s.unit, s.plist, s.wrapper, s.calls]) assert.equal(existsSync(path), false);
    }
  });
});
