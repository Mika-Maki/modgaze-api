import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { atomicWriteConfig, validateStartupConfig } from "../src/config.mjs";
import { ConfigStore } from "../src/admin-store.mjs";
import { createAdmin } from "../src/admin.mjs";

const baseConfig = () => ({ host: "127.0.0.1", port: 8787, groups: [{ id: "g", apiKeys: ["synthetic-config-key"], routes: { chat: { baseURL: "http://127.0.0.1:1/v1" } }, models: [{ id: "model" }] }] });
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "modgaze-listener-validation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, "config.json");
  await atomicWriteConfig(configPath, baseConfig());
  return { directory, configPath };
}

test("admin validate/import preflight rejects unstartable listeners before writes", async t => {
  const { directory, configPath } = await fixture(t);
  let reloads = 0;
  const admin = await createAdmin({ configPath, runDir: join(directory, "run"), adminPort: 0, reload: async () => { reloads++; } });
  await new Promise(resolve => admin.listen(0, "127.0.0.1", resolve));
  t.after(async () => { admin.closeAllConnections(); await new Promise(resolve => admin.close(resolve)); });
  const base = "http://127.0.0.1:" + admin.address().port;
  const setup = await fetch(base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "synthetic-config-password" }) });
  const cookie = setup.headers.get("set-cookie").split(";")[0];
  const { csrfToken } = await setup.json();
  const post = async (path, body) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json", cookie, "x-csrf-token": csrfToken }, body: JSON.stringify(body) });
  const original = await readFile(configPath);
  for (const extra of [{ host: "" }, { host: "bad host" }, { host: "http://127.0.0.1" }, { adminHost: 123 }, { adminHost: "bad host" }, { adminPort: 8787 }, { adminHttps: { enabled: true } }, { https: { keyFile: "missing.key", certFile: "missing.crt" } }, { adminAllowedHosts: ["*"] }, { adminPublicOrigin: "http://example.test" }]) {
    for (const [path, dryRun] of [["/api/config/validate", true], ["/api/config/import", true], ["/api/config/import", false]]) {
      const response = await post(path, { config: { ...baseConfig(), ...extra }, dryRun });
      assert.equal(response.status, 400, JSON.stringify({ extra, path, dryRun }));
      assert.deepEqual(await readFile(configPath), original);
    }
  }
  assert.equal(reloads, 0);
  const response = await post("/api/config/import", { config: { ...baseConfig(), adminHost: "0.0.0.0" } });
  assert.equal(response.status, 200);
  assert.ok((await response.json()).restartRequired.includes("管理台监听地址"));
  assert.equal(reloads, 1);
});

test("startup preflight validates router host even with admin disabled", async t => {
  const { configPath } = await fixture(t);
  for (const host of ["", "bad host", "http://127.0.0.1"]) {
    await assert.rejects(validateStartupConfig({ ...baseConfig(), host }, configPath, { adminEnabled: false }), /Invalid router host/);
    await atomicWriteConfig(configPath, { ...baseConfig(), host });
    const checked = spawnSync(process.execPath, ["src/server.mjs", "--check", "--no-admin", "--config", configPath], { cwd: new URL("..", import.meta.url), encoding: "utf8" });
    assert.equal(checked.status, 1, JSON.stringify({ host, stdout: checked.stdout, stderr: checked.stderr }));
  }
  const defaults = await validateStartupConfig({ ...baseConfig(), host: undefined }, configPath, { adminEnabled: false });
  assert.equal(defaults.compiled.host, "127.0.0.1");
});

test("startup preflight shares effective port overrides and disabled-admin semantics", async t => {
  const { configPath } = await fixture(t);
  await assert.rejects(validateStartupConfig({ ...baseConfig(), port: 8788 }, configPath), /port conflict/);
  const overridden = await validateStartupConfig({ ...baseConfig(), port: 8788, adminPort: "ignored" }, configPath, { adminPort: 9876 });
  assert.equal(overridden.adminPort, 9876);
  const disabled = await validateStartupConfig({ ...baseConfig(), port: 8788, adminPort: "ignored", adminHttps: { enabled: true } }, configPath, { adminEnabled: false });
  assert.equal(disabled.adminTLS, null);
  const store = new ConfigStore({ configPath, backupDir: join(configPath, "..", "backups"), reload: async () => {} });
  store.startupOptions = { adminEnabled: false };
  await store.replace({ ...baseConfig(), port: 8788 });
  const checked = spawnSync(process.execPath, ["src/server.mjs", "--check", "--no-admin", "--config", configPath], { cwd: new URL("..", import.meta.url), encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stderr);
});

test("TLS preflight validates certificate material, permissions and all listener conflicts", async t => {
  const { directory, configPath } = await fixture(t);
  for (const name of ["one", "two"]) {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", join(directory, name + ".key"), "-out", join(directory, name + ".crt"), "-subj", "/CN=localhost"], { stdio: "ignore" });
    await chmod(join(directory, name + ".key"), 0o600);
  }
  const https = { port: 8443, keyFile: "one.key", certFile: "one.crt" };
  await validateStartupConfig({ ...baseConfig(), https }, configPath);
  for (const config of [
    { ...baseConfig(), https: { ...https, port: 8787 } },
    { ...baseConfig(), https: { ...https, port: 8788 } },
    { ...baseConfig(), https, adminHttps: https },
    { ...baseConfig(), adminHttps: { ...https, certFile: "two.crt" } },
  ]) await assert.rejects(validateStartupConfig(config, configPath));
  await chmod(join(directory, "one.key"), 0o644);
  await assert.rejects(validateStartupConfig({ ...baseConfig(), https }, configPath), /0600/);
  await chmod(join(directory, "one.key"), 0o600);
  const store = new ConfigStore({ configPath, backupDir: join(directory, "backups"), reload: async () => {} });
  const original = await readFile(configPath);
  await assert.rejects(store.replace({ ...baseConfig(), adminHttps: { ...https, certFile: "two.crt" } }));
  assert.deepEqual(await readFile(configPath), original);
});
