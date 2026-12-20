import { test } from "node:test";
import assert from "node:assert/strict";
import { insertRewrite } from "../mods/prompt-improver/insert.js";
import { readComposer } from "../mods/prompt-improver/improver.js";

const claudeScreen = (...rows) => ({
  code: 0,
  stdout: JSON.stringify({
    complete: true,
    how: "screen",
    text: ["output above", "───────────────────", ...rows, "───────────────────",
      "  Opus 5.5 v2.1.308 /tmp/probe $0.00",
      "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 2 agents"].join("\n"),
  }),
});
const noComposer = { code: 0, stdout: JSON.stringify({ complete: true, how: "screen", text: "$ exit\nbye" }) };
const DRAFT = { text: "fix it now", lines: 2 };
const draftScreen = claudeScreen("❯ fix it", "  now");
const emptyScreen = claudeScreen("❯ ");

// Fakes: a script of screens returned per read, and a log of every host call.
function setup({ screens, focus = { terminal: "t1", shown: null }, clipboard = "old", afterFocus } = {}) {
  const log = [];
  const state = { clipboard, reads: 0 };
  const deps = {
    run: (name, args) => log.push([name, args]),
    focused: () => (typeof focus === "function" ? focus(log) : focus),
    readScreen: async () => screens[Math.min(state.reads++, screens.length - 1)],
    readClipboard: () => state.clipboard,
    writeClipboard: (t) => {
      state.clipboard = t;
      log.push(["clip", t]);
    },
    sleep: async () => {},
    extract: readComposer,
  };
  return { deps, log, state };
}
const job = { terminal: "t1", kind: "claude", draft: DRAFT, prompt: "REWRITE" };
const sentKeys = (log) => log.filter(([n]) => n === "terminal.send_key").map(([, a]) => a.keys);

test("a focus mismatch sends nothing", async () => {
  const { deps, log } = setup({ screens: [draftScreen], focus: { terminal: "t2", shown: null } });
  const r = await insertRewrite(deps, job);
  assert.equal(r.ok, false);
  assert.deepEqual(sentKeys(log), []);
  assert.ok(!log.some(([n]) => n === "terminal.paste" || n === "clip"));
});

test("a shown replacement sends nothing", async () => {
  const { deps, log } = setup({ screens: [draftScreen], focus: { terminal: "t1", shown: "t9" } });
  assert.equal((await insertRewrite(deps, job)).ok, false);
  assert.deepEqual(sentKeys(log), []);
});

test("a changed draft sends nothing", async () => {
  const { deps, log } = setup({ screens: [claudeScreen("❯ other text")] });
  const r = await insertRewrite(deps, job);
  assert.match(r.message, /draft changed/);
  assert.deepEqual(log.filter(([n]) => n !== "pane.focus"), []);
});

test("a composer that is not cleared gets no paste and keeps the rewrite on the clipboard", async () => {
  const { deps, log, state } = setup({ screens: [draftScreen, draftScreen] });
  const r = await insertRewrite(deps, job);
  assert.equal(r.ok, false);
  assert.match(r.message, /clipboard/);
  assert.equal(state.clipboard, "REWRITE");
  assert.ok(!log.some(([n]) => n === "terminal.paste"));
});

test("an agent that is gone after the clear gets no paste", async () => {
  const { deps, log, state } = setup({ screens: [draftScreen, noComposer] });
  const r = await insertRewrite(deps, job);
  assert.equal(r.ok, false);
  assert.ok(!log.some(([n]) => n === "terminal.paste"));
  assert.equal(state.clipboard, "REWRITE");
});

test("focus lost after the clear gets no paste", async () => {
  let calls = 0;
  const { deps, log, state } = setup({
    screens: [draftScreen, emptyScreen],
    focus: () => (++calls > 1 ? { terminal: "t2", shown: null } : { terminal: "t1", shown: null }),
  });
  assert.equal((await insertRewrite(deps, job)).ok, false);
  assert.ok(!log.some(([n]) => n === "terminal.paste"));
  assert.equal(state.clipboard, "REWRITE");
});

test("a confirmed paste restores the old clipboard", async () => {
  const { deps, log, state } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ REWRITE")] });
  const r = await insertRewrite(deps, job);
  assert.deepEqual(r, { ok: true });
  assert.equal(state.clipboard, "old");
  const names = log.map(([n]) => n);
  assert.ok(names.indexOf("terminal.paste") > names.indexOf("clip"));
});

test("an empty old clipboard comes back as an empty string", async () => {
  const { deps, state } = setup({ screens: [draftScreen, emptyScreen, claudeScreen("❯ REWRITE")], clipboard: null });
  assert.equal((await insertRewrite(deps, job)).ok, true);
  assert.equal(state.clipboard, "");
});

test("a paste chip counts as a confirmed paste", async () => {
  const { deps } = setup({ screens: [draftScreen, emptyScreen, claudeScreen("❯ [Pasted text #1 +40 lines]")] });
  assert.equal((await insertRewrite(deps, job)).ok, true);
});

test("a paste never seen keeps the rewrite on the clipboard", async () => {
  const { deps, state } = setup({ screens: [draftScreen, emptyScreen] });
  const r = await insertRewrite(deps, job);
  assert.equal(r.ok, false);
  assert.match(r.message, /clipboard/);
  assert.equal(state.clipboard, "REWRITE");
});

test("an exception after the keys leaves the rewrite on the clipboard", async () => {
  const { deps, state } = setup({ screens: [draftScreen] });
  let n = 0;
  deps.readScreen = async () => {
    if (n++ > 0) throw new Error("boom");
    return draftScreen;
  };
  const r = await insertRewrite(deps, job);
  assert.equal(r.ok, false);
  assert.equal(state.clipboard, "REWRITE");
});

test("it moves to the last row first and never sends enter", async () => {
  const { deps, log } = setup({ screens: [draftScreen, emptyScreen, claudeScreen("❯ REWRITE")] });
  await insertRewrite(deps, job);
  const keys = sentKeys(log);
  assert.deepEqual(keys.slice(0, 2), ["down", "down"]);
  assert.ok(keys.length > 2);
  for (const k of keys) assert.ok(["down", "ctrl-e", "ctrl-u", "backspace"].includes(k), k);
  for (const [, a] of log.filter(([n]) => n === "terminal.send_key")) assert.equal(a.terminal, "t1");
});
