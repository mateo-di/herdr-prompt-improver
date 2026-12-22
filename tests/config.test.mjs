import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync, statSync, lstatSync, readdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG = join(dirname(fileURLToPath(import.meta.url)), "../mods/prompt-improver/config.py");

function runConfig(path, backend, model) {
  return spawnSync("python3", ["-I", CONFIG, path, backend, model], {
    encoding: "utf8",
    timeout: 10000,
  });
}

test("config.py creates a missing file with mode 0600", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfg-test-"));
  const p = join(dir, "prompt-improver.json");
  const r = runConfig(p, "claude", "claude-sonnet-5-5");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "ok\n");
  const got = JSON.parse(readFileSync(p, "utf8"));
  assert.deepEqual(got, { backend: "claude", model: "claude-sonnet-5-5" });
  assert.equal(statSync(p).mode & 0o777, 0o600);
  rmSync(dir, { recursive: true, force: true });
});

test("config.py keeps other keys and removes model when empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfg-test-"));
  const p = join(dir, "prompt-improver.json");
  writeFileSync(p, JSON.stringify({ backend: "opencode", model: "old", replace: "confirm", history: 10 }) + "\n", { mode: 0o644 });
  const r = runConfig(p, "codex", "");
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(readFileSync(p, "utf8"));
  assert.deepEqual(got, { backend: "codex", replace: "confirm", history: 10 });
  assert.equal("model" in got, false);
  assert.equal(statSync(p).mode & 0o777, 0o644);
  rmSync(dir, { recursive: true, force: true });
});

test("config.py refuses malformed JSON and leaves file untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfg-test-"));
  const p = join(dir, "prompt-improver.json");
  writeFileSync(p, "{not json", { mode: 0o600 });
  const before = readFileSync(p, "utf8");
  const r = runConfig(p, "codex", "");
  assert.equal(r.status, 1);
  assert.notEqual(r.stderr.trim(), "");
  assert.equal(readFileSync(p, "utf8"), before);
  rmSync(dir, { recursive: true, force: true });
});

test("config.py refuses non-UTF-8 content and leaves file untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfg-test-"));
  const p = join(dir, "prompt-improver.json");
  const before = Buffer.from([0xff, 0xfe, 0x7b, 0x7d]);
  writeFileSync(p, before, { mode: 0o600 });
  const r = runConfig(p, "codex", "");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not valid JSON/);
  assert.deepEqual(readFileSync(p), before);
  rmSync(dir, { recursive: true, force: true });
});

test("config.py refuses a non-object JSON file", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfg-test-"));
  const p = join(dir, "prompt-improver.json");
  writeFileSync(p, "[]\n", { mode: 0o600 });
  const r = runConfig(p, "codex", "");
  assert.equal(r.status, 1);
  assert.equal(readFileSync(p, "utf8"), "[]\n");
  rmSync(dir, { recursive: true, force: true });
});

test("config.py follows a symlink to its target and keeps mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfg-test-"));
  const target = join(dir, "real.json");
  const link = join(dir, "link.json");
  writeFileSync(target, JSON.stringify({ replace: "confirm", history: 5 }) + "\n", { mode: 0o640 });
  symlinkSync(target, link);
  const r = runConfig(link, "opencode", "openrouter/deepseek/deepseek-v4.1-flash");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "ok\n");
  const got = JSON.parse(readFileSync(target, "utf8"));
  assert.deepEqual(got, { replace: "confirm", history: 5, backend: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash" });
  assert.equal(statSync(target).mode & 0o777, 0o640);
  assert.ok(lstatSync(link).isSymbolicLink());
  rmSync(dir, { recursive: true, force: true });
});

test("config.py leaves no partial temp file on replace failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfg-test-"));
  const p = join(dir, "prompt-improver.json");
  writeFileSync(p, JSON.stringify({ keep: true }) + "\n", { mode: 0o600 });
  chmodSync(dir, 0o500);
  try {
    const r = runConfig(p, "codex", "");
    assert.equal(r.status, 1);
    const files = readdirSync(dir);
    assert.deepEqual(files, ["prompt-improver.json"]);
    assert.deepEqual(JSON.parse(readFileSync(p, "utf8")), { keep: true });
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});
