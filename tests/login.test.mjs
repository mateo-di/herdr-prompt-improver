import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const LOGIN = join(dirname(fileURLToPath(import.meta.url)), "../mods/prompt-improver/login.py");
const SECRET = "SUPER_SECRET_TOKEN_12345";

function fakeOpencode(script) {
  const dir = mkdtempSync(join(tmpdir(), "login-test-"));
  const bin = join(dir, "opencode");
  const log = join(dir, "log.jsonl");
  writeFileSync(bin, `#!${process.execPath}\n${script}\n`);
  chmodSync(bin, 0o755);
  return { dir, bin, log };
}

function runLogin(bin, provider, importCmd, env = {}) {
  return spawnSync("python3", ["-I", LOGIN, bin, provider, ...importCmd], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 10000,
  });
}

function assertNoSecret(r, logText = "") {
  for (const s of [r.stdout, r.stderr, logText]) {
    assert.equal(String(s).includes(SECRET), false, `secret leaked: ${s}`);
  }
}

test("login.py copies only the active key entry for the provider", () => {
  const { dir, bin, log } = fakeOpencode(`
const fs = require('fs');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
const out = [
  { id: "1", integrationID: "other", label: "other", active: true, value: { type: "key", key: "${SECRET}-other" } },
  { id: "2", integrationID: "openrouter", label: "a", active: false, value: { type: "key", key: "${SECRET}-inactive" } },
  { id: "3", integrationID: "openrouter", label: "b", active: true, value: { type: "key", key: "${SECRET}-active" } },
];
process.stdout.write(JSON.stringify(out));
`);
  const importLog = join(dir, "import.json");
  const importBin = join(dir, "import");
  writeFileSync(importBin, `#!${process.execPath}
const fs=require('fs');
fs.writeFileSync(process.env.IMPORT_LOG, fs.readFileSync(0,'utf8'));
`);
  chmodSync(importBin, 0o755);
  const r = runLogin(bin, "openrouter", [importBin, "auth", "import", "--standalone"], { FAKE_LOG: log, IMPORT_LOG: importLog });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "copied\n");
  const got = JSON.parse(readFileSync(importLog, "utf8"));
  assert.equal(got.length, 1);
  assert.equal(got[0].id, "3");
  assert.equal(got[0].value.key, `${SECRET}-active`);
  const argv = JSON.parse(readFileSync(log, "utf8").trim().split("\n")[0]);
  assert.deepEqual(argv, ["auth", "export", "--standalone", "openrouter"]);
  assertNoSecret(r, readFileSync(log, "utf8"));
  rmSync(dir, { recursive: true, force: true });
});

test("login.py picks first key entry when none active", () => {
  const { dir, bin, log } = fakeOpencode(`
const fs = require('fs');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write(JSON.stringify([
  { integrationID: "openrouter", active: false, value: { type: "key", key: "${SECRET}-first" } },
  { integrationID: "openrouter", active: false, value: { type: "key", key: "${SECRET}-second" } },
]));
`);
  const importLog = join(dir, "import.json");
  const importBin = join(dir, "import");
  writeFileSync(importBin, `#!${process.execPath}
const fs=require('fs');
fs.writeFileSync(process.env.IMPORT_LOG, fs.readFileSync(0,'utf8'));
`);
  chmodSync(importBin, 0o755);
  const r = runLogin(bin, "openrouter", [importBin], { FAKE_LOG: log, IMPORT_LOG: importLog });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "copied\n");
  const got = JSON.parse(readFileSync(importLog, "utf8"));
  assert.equal(got[0].value.key, `${SECRET}-first`);
  assertNoSecret(r, readFileSync(log, "utf8"));
  rmSync(dir, { recursive: true, force: true });
});

test("login.py returns none when no entry for provider", () => {
  const { dir, bin, log } = fakeOpencode(`
const fs = require('fs');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write(JSON.stringify([{ integrationID: "other", active: true, value: { type: "key", key: "${SECRET}" } }]));
`);
  const r = runLogin(bin, "openrouter", [process.execPath, "-e", "process.exit(1)"], { FAKE_LOG: log });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "none\n");
  assertNoSecret(r, readFileSync(log, "utf8"));
  rmSync(dir, { recursive: true, force: true });
});

test("login.py returns oauth when provider has only oauth entries", () => {
  const { dir, bin, log } = fakeOpencode(`
const fs = require('fs');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write(JSON.stringify([{ integrationID: "openai", active: true, value: { type: "oauth", token: "${SECRET}" } }]));
`);
  const r = runLogin(bin, "openai", [process.execPath, "-e", "process.exit(1)"], { FAKE_LOG: log });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "oauth\n");
  assertNoSecret(r, readFileSync(log, "utf8"));
  rmSync(dir, { recursive: true, force: true });
});

test("login.py fails with fixed message on export failure and does not relay output", () => {
  const { dir, bin, log } = fakeOpencode(`
const fs=require('fs'); fs.appendFileSync(process.env.FAKE_LOG, 'ran\\n');
process.stderr.write("boom ${SECRET}");
process.exit(2);
`);
  const r = runLogin(bin, "openrouter", [process.execPath, "-e", ""], { FAKE_LOG: log });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "could not export opencode login\n");
  assertNoSecret(r, readFileSync(log, "utf8"));
  rmSync(dir, { recursive: true, force: true });
});

test("login.py fails with fixed message on malformed export output", () => {
  const { dir, bin } = fakeOpencode(`
process.stdout.write('{"broken": "${SECRET}"');
`);
  const r = runLogin(bin, "openrouter", [process.execPath, "-e", ""], {});
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "could not read opencode login\n");
  assertNoSecret(r);
  rmSync(dir, { recursive: true, force: true });
});

test("login.py fails with fixed message on import failure and does not relay output", () => {
  const { dir, bin } = fakeOpencode(`
process.stdout.write(JSON.stringify([{ integrationID: "openrouter", active: true, value: { type: "key", key: "${SECRET}" } }]));
`);
  const importBin = join(dir, "import");
  writeFileSync(importBin, `#!${process.execPath}
process.stderr.write("nope ${SECRET}"); process.exit(7);
`);
  chmodSync(importBin, 0o755);
  const r = runLogin(bin, "openrouter", [importBin], {});
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "could not import opencode login\n");
  assertNoSecret(r);
  rmSync(dir, { recursive: true, force: true });
});

test("login.py returns oauth for active oauth even when an inactive key exists", () => {
  const { dir, bin, log } = fakeOpencode(`
const fs = require('fs');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write(JSON.stringify([
  { integrationID: "openrouter", active: false, value: { type: "key", key: "${SECRET}-inactive" } },
  { integrationID: "openrouter", active: true, value: { type: "oauth", token: "${SECRET}-oauth" } },
]));
`);
  const importLog = join(dir, "import.json");
  const importBin = join(dir, "import");
  writeFileSync(importBin, `#!${process.execPath}
const fs=require('fs');
fs.writeFileSync(process.env.IMPORT_LOG, fs.readFileSync(0,'utf8'));
`);
  chmodSync(importBin, 0o755);
  const r = runLogin(bin, "openrouter", [importBin], { FAKE_LOG: log, IMPORT_LOG: importLog });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "oauth\n");
  assert.equal(existsSync(importLog), false);
  assertNoSecret(r, readFileSync(log, "utf8"));
  rmSync(dir, { recursive: true, force: true });
});

test("login.py copies active key even when an inactive oauth exists", () => {
  const { dir, bin, log } = fakeOpencode(`
const fs = require('fs');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write(JSON.stringify([
  { integrationID: "openrouter", active: false, value: { type: "oauth", token: "${SECRET}-oauth" } },
  { integrationID: "openrouter", active: true, value: { type: "key", key: "${SECRET}-active" } },
]));
`);
  const importLog = join(dir, "import.json");
  const importBin = join(dir, "import");
  writeFileSync(importBin, `#!${process.execPath}
const fs=require('fs');
fs.writeFileSync(process.env.IMPORT_LOG, fs.readFileSync(0,'utf8'));
`);
  chmodSync(importBin, 0o755);
  const r = runLogin(bin, "openrouter", [importBin], { FAKE_LOG: log, IMPORT_LOG: importLog });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "copied\n");
  const got = JSON.parse(readFileSync(importLog, "utf8"));
  assert.equal(got.length, 1);
  assert.equal(got[0].value.key, `${SECRET}-active`);
  assertNoSecret(r, readFileSync(log, "utf8"));
  rmSync(dir, { recursive: true, force: true });
});
