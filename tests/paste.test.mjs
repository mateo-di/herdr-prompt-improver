import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { sanitize, pasteChunks, hasHiddenChars } from "../mods/prompt-improver/improver.js";

const PASTE = join(dirname(fileURLToPath(import.meta.url)), "../mods/prompt-improver/paste.py");
const CLEAR = "\x05\x15\x7f\x1b[3~";
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const bracketed = (s) => `\x1b[200~${s}\x1b[201~`;

// A fake `herdr-core` that speaks the framed protocol (9-byte header: channel
// u32, kind u8, length u32) and records every request and input frame.
const FAKE = `#!${process.execPath}
const fs = require("fs");
const log = (o) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + "\\n");
log({ argv: process.argv.slice(2) });
const mode = process.env.FAKE_MODE || "ok";
let buf = Buffer.alloc(0);
let hello = false;
const out = (channel, kind, data) => {
  const h = Buffer.alloc(9);
  h.writeUInt32LE(channel, 0); h.writeUInt8(kind, 4); h.writeUInt32LE(data.length, 5);
  process.stdout.write(Buffer.concat([h, data]));
};
const json = (id, result) => out(0, 0, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result })));
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    if (!hello) {
      const i = buf.indexOf(10);
      if (i < 0) return;
      const req = JSON.parse(buf.slice(0, i).toString());
      buf = buf.slice(i + 1);
      hello = true;
      log({ hello: req.params });
      if (mode === "close") process.exit(0);
      const features = mode === "nofeature" ? [] : ["automatic_input"];
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features } }) + "\\n");
      continue;
    }
    if (buf.length < 9) return;
    const len = buf.readUInt32LE(5);
    if (buf.length < 9 + len) return;
    const channel = buf.readUInt32LE(0), kind = buf.readUInt8(4), data = buf.slice(9, 9 + len);
    buf = buf.slice(9 + len);
    if (channel === 0) {
      const req = JSON.parse(data.toString());
      log({ method: req.method, params: req.params, t: Date.now() });
      if (req.method === "terminal.attach") json(req.id, { channel: 7, automatic_input: mode !== "noterminal" });
      else json(req.id, {});
    } else log({ channel, kind, text: data.toString(), t: Date.now() });
  }
});
`;

function run(args, mode = "ok", { fake = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "paste-test-"));
  if (fake) {
    writeFileSync(join(dir, "herdr-core"), FAKE);
    chmodSync(join(dir, "herdr-core"), 0o755);
  }
  const logFile = join(dir, "log");
  const r = spawnSync("python3", ["-I", PASTE, ...args], {
    env: { PATH: `${dir}:/usr/bin:/bin`, FAKE_LOG: logFile, FAKE_MODE: mode },
    encoding: "utf8",
    timeout: 15000,
  });
  const log = existsSync(logFile)
    ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  rmSync(dir, { recursive: true, force: true });
  return { r, log, frames: log.filter((l) => l.kind === 6), started: log.some((l) => l.argv) };
}

test("paste.py follows the framed protocol: hello, attach 80x24 resumed, kind 6 frames 20 ms apart, terminal.get", () => {
  const chunks = [...Array(12).fill(CLEAR), bracketed("hola\nmundo\tok")];
  const { r, log, frames, started } = run(["t1:2", ...chunks.map(b64)]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "ok");
  assert.ok(started);
  assert.deepEqual(log.find((l) => l.argv).argv, ["connect"]);
  assert.deepEqual(log.find((l) => l.hello).hello, { framed: true });
  const attach = log.find((l) => l.method === "terminal.attach");
  assert.deepEqual(attach.params, { terminal: "t1:2", cols: 80, rows: 24, resumed: true });
  assert.equal(frames.length, 13);
  assert.ok(frames.every((f) => f.channel === 7));
  assert.deepEqual(frames.map((f) => f.text), chunks);
  for (let i = 1; i < frames.length; i++) assert.ok(frames[i].t - frames[i - 1].t >= 15, `gap ${i}`);
  const order = log.filter((l) => l.method || l.kind).map((l) => l.method ?? "frame");
  assert.equal(order.at(-1), "terminal.get");
  assert.ok(order.indexOf("terminal.attach") < order.indexOf("frame"));
});

test("paste.py refuses a core without automatic_input, a terminal without it, and a closed connection", () => {
  for (const mode of ["nofeature", "noterminal", "close"]) {
    const { r, frames } = run(["t1", b64(CLEAR)], mode);
    assert.equal(r.status, 1, mode);
    assert.notEqual(r.stdout.trim(), "ok", mode);
    assert.equal(frames.length, 0, mode);
  }
});

test("paste.py refuses every other chunk before connecting", () => {
  const bad = [
    "\r", "\n", "\x1b", "\x03", "x", "\x1b[A", CLEAR + CLEAR, CLEAR + "x",
    bracketed(""), bracketed("a\rb"), bracketed("a\x1bb"), bracketed("a\x00b"), bracketed("a\x7fb"),
    bracketed("a\x9bb"), bracketed("a\u{e0041}b"), bracketed("a\u2028b"), bracketed("a\u2029b"), bracketed("a\u00adb"), "\x1b[200~no close", "no open\x1b[201~", bracketed("a") + "\r",
    bracketed("a") + bracketed("b"),
  ];
  for (const chunk of bad) {
    const { r, started } = run(["t1", b64(chunk)]);
    assert.equal(r.status, 1, JSON.stringify(chunk));
    assert.equal(started, false, JSON.stringify(chunk));
  }
});

test("paste.py refuses bad base64, a bad terminal id, no chunks and too many chunks before connecting", () => {
  for (const args of [
    ["t1", "!!!not-base64"], ["t1", Buffer.from([0xff, 0xfe]).toString("base64")],
    ["t1;rm", b64(CLEAR)], ["t1\n", b64(CLEAR)], ["-x", b64(CLEAR)], [".t", b64(CLEAR)], ["", b64(CLEAR)], ["t1"], [],
    ["t1", ...Array(201).fill(b64(CLEAR))],
  ]) {
    const { r, started } = run(args);
    assert.equal(r.status, 1, JSON.stringify(args).slice(0, 40));
    assert.equal(started, false);
  }
});

test("paste.py without herdr-core fails closed", () => {
  const { r } = run(["t1", b64(CLEAR)], "ok", { fake: false });
  assert.equal(r.status, 1);
  assert.notEqual(r.stdout.trim(), "ok");
});

// One table for the JS filters and paste.py, so they cannot drift apart.
const FAMILY = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}";
const PERSIAN = "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645";
const KEPT = [FAMILY, PERSIAN, "caf\u00e9 \u2764\ufe0f ok"];
const HIDDEN_CASES = [
  "a\u200db", "\u200d\u{1f468}", "\u{1f468}\u200d\u200d\u{1f469}", "a\u200cb", "\u{1f468}\u200d",
  "a\u034fb", "a\u206ab", "a\u206fb", "a\ufff9b", "a\ufffbb", "a\u{e0100}b", "a\u{e01ef}b",
  "a\u{e0041}b", "a\u2028b", "a\u00adb", "a\u200bb",
];

test("the JS filters and paste.py agree on hidden characters and joiners", () => {
  for (const text of KEPT) {
    assert.equal(sanitize(text), text, text);
    assert.doesNotThrow(() => pasteChunks(text));
    const { r } = run(["t1", b64(bracketed(text))]);
    assert.equal(r.stdout.trim(), "ok", text);
  }
  for (const text of HIDDEN_CASES) {
    const label = JSON.stringify(text);
    assert.equal(hasHiddenChars(text), true, label);
    assert.notEqual(sanitize(text), text, label);
    assert.throws(() => pasteChunks(text), label);
    const { r, started } = run(["t1", b64(bracketed(text))]);
    assert.equal(r.status, 1, label);
    assert.equal(started, false, label);
  }
});
