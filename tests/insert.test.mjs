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
  const state = { clipboard, reads: 0, events: [] };
  const deps = {
    run: (name, args) => (state.events.push(name), log.push([name, args])),
    focused: () => (state.events.push("focused"), typeof focus === "function" ? focus(log) : focus),
    readScreen: async () => (state.events.push("read"), screens[Math.min(state.reads++, screens.length - 1)]),
    readClipboard: () => state.clipboard,
    writeClipboard: (t) => {
      if (state.throwOnWrite) throw new Error("clipboard busy");
      state.clipboard = t;
      state.events.push("clip");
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
  assert.deepEqual(log, []);
});

test("a composer that is not cleared gets no paste and keeps the rewrite on the clipboard", async () => {
  const { deps, log, state } = setup({ screens: [draftScreen] });
  const r = await insertRewrite(deps, job);
  assert.equal(r.ok, false);
  assert.match(r.message, /on your clipboard/);
  assert.equal(state.clipboard, "REWRITE");
  assert.ok(!log.some(([n]) => n === "terminal.paste"));
});

test("a leftover piece of the draft is not cleared, ghost text is", async () => {
  const left = setup({ screens: [draftScreen, claudeScreen("❯ fix it")] });
  const partly = setup({ screens: [claudeScreen("❯ fix it"), claudeScreen("❯ it")] });
  assert.equal((await insertRewrite(partly.deps, { ...job, draft: { text: "fix it" } })).ok, false);
  assert.ok(!partly.log.some(([n]) => n === "terminal.paste"));
  assert.equal((await insertRewrite(left.deps, job)).ok, false);
  assert.ok(!left.log.some(([n]) => n === "terminal.paste"));
  const hint = setup({ screens: [draftScreen, claudeScreen("❯ add a regression test"), claudeScreen("❯ add a regression test"), claudeScreen("❯ REWRITE")] });
  assert.equal((await insertRewrite(hint.deps, job)).ok, true);
  const wrapped = setup({ screens: [claudeScreen("❯ fixit", "  now"), claudeScreen("❯ fix i", "  t now")] });
  assert.equal((await insertRewrite(wrapped.deps, { ...job, draft: { text: "fixit now" } })).ok, false);
  assert.ok(!wrapped.log.some(([n]) => n === "terminal.paste"));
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

test("nothing awaits between the last focus check and the paste", async () => {
  const { deps, state } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ REWRITE")] });
  assert.equal((await insertRewrite(deps, job)).ok, true);
  const last = state.events.lastIndexOf("focused");
  const paste = state.events.indexOf("terminal.paste");
  assert.ok(paste > last);
  assert.ok(!state.events.slice(last, paste).includes("read"));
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
  const { deps, state } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ REWRITE")], clipboard: null });
  assert.equal((await insertRewrite(deps, job)).ok, true);
  assert.equal(state.clipboard, "");
});

test("a new paste chip confirms the paste, one that was already there does not", async () => {
  const fresh = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ [Pasted text #1 +40 lines]")] });
  assert.equal((await insertRewrite(fresh.deps, job)).ok, true);
  const old = claudeScreen("❯ [Pasted text #1 +40 lines]");
  const stale = setup({ screens: [draftScreen, old, old, old] });
  assert.equal((await insertRewrite(stale.deps, job)).ok, false);
});

test("unrelated composer text does not confirm the paste", async () => {
  const { deps, state } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ something else entirely")] });
  const r = await insertRewrite(deps, job);
  assert.equal(r.ok, false);
  assert.equal(state.clipboard, "REWRITE");
});

test("a long rewrite is confirmed by its first 40 normalized characters", async () => {
  const long = "Investigate why the CI test job has been failing since yesterday with ECONNREFUSED";
  const { deps } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ Investigate why the CI test job has been", "  failing since")] });
  assert.equal((await insertRewrite(deps, { ...job, prompt: long })).ok, true);
});

test("a paste never seen keeps the rewrite on the clipboard", async () => {
  const { deps, state } = setup({ screens: [draftScreen, emptyScreen] });
  const r = await insertRewrite(deps, job);
  assert.equal(r.ok, false);
  assert.match(r.message, /on your clipboard/);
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

test("a failed clipboard write does not claim the rewrite is on the clipboard", async () => {
  const { deps, state } = setup({ screens: [draftScreen] });
  state.throwOnWrite = true;
  const r = await insertRewrite(deps, job);
  assert.equal(r.ok, false);
  assert.ok(!/is on your clipboard/.test(r.message));
  assert.match(r.message, /could not be copied/);
});

test("a rewrite with secrets is never left on the clipboard after a failure", async () => {
  const secret = { ...job, prompt: "use SECRETVALUE", hasSecrets: true };
  const notCleared = setup({ screens: [draftScreen] });
  const a = await insertRewrite(notCleared.deps, secret);
  assert.equal(a.ok, false);
  assert.match(a.message, /holds secrets/);
  assert.equal(notCleared.state.clipboard, "old");

  const unseen = setup({ screens: [draftScreen, emptyScreen] });
  const b = await insertRewrite(unseen.deps, secret);
  assert.equal(b.ok, false);
  assert.equal(unseen.state.clipboard, "old");
  assert.ok(!unseen.log.filter(([n]) => n === "clip").slice(-1)[0][1].includes("SECRETVALUE"));

  const empty = setup({ screens: [draftScreen, emptyScreen], clipboard: null });
  await insertRewrite(empty.deps, secret);
  assert.equal(empty.state.clipboard, "");
});

test("it never navigates by arrow keys and never sends enter", async () => {
  const { deps, log } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ REWRITE")] });
  await insertRewrite(deps, job);
  const keys = sentKeys(log);
  assert.ok(keys.length > 0);
  for (const k of keys) assert.ok(["ctrl-e", "ctrl-u", "backspace", "delete"].includes(k), k);
  for (const [, a] of log.filter(([n]) => n === "terminal.send_key")) assert.equal(a.terminal, "t1");
});

const tryScreen = claudeScreen('❯ Try "fix lint errors"');

test("an empty composer showing a placeholder the draft contains is not cleared", async () => {
  const text = 'please Try "fix lint errors" now';
  const typed = claudeScreen('❯ please Try "fix lint errors" now');
  const same = setup({ screens: [typed, tryScreen] });
  const r = await insertRewrite(same.deps, { ...job, draft: { text } });
  assert.equal(r.ok, false);
  assert.ok(!same.log.some(([n]) => n === "terminal.paste"));
  const other = setup({ screens: [draftScreen, tryScreen, tryScreen, claudeScreen("❯ REWRITE")] });
  assert.equal((await insertRewrite(other.deps, job)).ok, true);
});

test("the paste is confirmed across a screen wrap inside the first 40 characters", async () => {
  const long = "Investigate why the CI test job has been failing since yesterday";
  const wrapped = claudeScreen("❯ Investigate why the CI te", "  st job has been failing since");
  const { deps } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, wrapped] });
  assert.equal((await insertRewrite(deps, { ...job, prompt: long })).ok, true);
});

test("a restore failure after a confirmed paste is still ok", async () => {
  const { deps, state } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ REWRITE")] });
  const write = deps.writeClipboard;
  let writes = 0;
  deps.writeClipboard = (t) => {
    if (++writes > 1) throw new Error("busy");
    write(t);
  };
  assert.deepEqual(await insertRewrite(deps, job), { ok: true });
  assert.equal(state.clipboard, "REWRITE");
});

test("a failed restore with secrets says the clipboard may hold the rewrite", async () => {
  const { deps } = setup({ screens: [draftScreen, emptyScreen] });
  const write = deps.writeClipboard;
  let writes = 0;
  deps.writeClipboard = (t) => {
    if (++writes > 1) throw new Error("busy");
    write(t);
  };
  const r = await insertRewrite(deps, { ...job, prompt: "use SECRETVALUE", hasSecrets: true });
  assert.equal(r.ok, false);
  assert.match(r.message, /Could not restore your clipboard; it may still hold the rewrite with secrets\./);
});

test("Esc before the keys sends nothing", async () => {
  const { deps, log } = setup({ screens: [draftScreen] });
  const r = await insertRewrite({ ...deps, aborted: () => true }, job);
  assert.equal(r.message, "Cancelled; nothing was changed.");
  assert.deepEqual(log, []);
});

test("Esc after the keys never pastes and never leaves secrets on the clipboard", async () => {
  const sent = setup({ screens: [draftScreen, emptyScreen, emptyScreen] });
  let sentKey = false;
  const run = sent.deps.run;
  sent.deps.run = (n, a) => {
    if (n === "terminal.send_key") sentKey = true;
    return run(n, a);
  };
  sent.deps.aborted = () => sentKey;
  const secret = await insertRewrite(sent.deps, { ...job, prompt: "use SECRETVALUE", hasSecrets: true });
  assert.equal(secret.ok, false);
  assert.match(secret.message, /^Cancelled/);
  assert.ok(!sent.log.some(([n]) => n === "terminal.paste"));
  assert.equal(sent.state.clipboard, "old");

  const plain = setup({ screens: [draftScreen, emptyScreen, emptyScreen] });
  let keyed = false;
  const run2 = plain.deps.run;
  plain.deps.run = (n, a) => {
    if (n === "terminal.send_key") keyed = true;
    return run2(n, a);
  };
  plain.deps.aborted = () => keyed;
  assert.equal((await insertRewrite(plain.deps, job)).ok, false);
  assert.ok(!plain.log.some(([n]) => n === "terminal.paste"));
});


test("a Codex placeholder differing only in case from the draft is cleared", async () => {
  const codexScreen = (...rows) => ({ code: 0, stdout: JSON.stringify({ complete: true, how: "screen", text: ["out", ...rows, "  ? for shortcuts"].join("\n") }) });
  const { deps } = setup({ screens: [codexScreen("› please explain this codebase to me"), codexScreen("› Explain this codebase"), codexScreen("› Explain this codebase"), codexScreen("› REWRITE")] });
  const r = await insertRewrite(deps, { ...job, kind: "codex", draft: { text: "please explain this codebase to me" } });
  assert.equal(r.ok, true);
});

test("one transient restore failure after the paste is retried", async () => {
  const { deps, state } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ REWRITE")] });
  const write = deps.writeClipboard;
  let writes = 0;
  deps.writeClipboard = (t) => {
    if (++writes === 2) throw new Error("busy");
    write(t);
  };
  assert.deepEqual(await insertRewrite(deps, { ...job, hasSecrets: true }), { ok: true });
  assert.equal(state.clipboard, "old");
});

test("a restore that always fails with secrets is reported after the paste", async () => {
  const { deps } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ use SECRETVALUE")] });
  const write = deps.writeClipboard;
  let writes = 0;
  deps.writeClipboard = (t) => {
    if (++writes > 1) throw new Error("busy");
    write(t);
  };
  const r = await insertRewrite(deps, { ...job, prompt: "use SECRETVALUE", hasSecrets: true });
  assert.deepEqual(r, { ok: false, message: "Inserted. Could not restore your clipboard; it may still hold the rewrite with secrets." });
});

test("Esc during the clear poll never pastes", async () => {
  const { deps, log } = setup({ screens: [draftScreen, draftScreen, draftScreen] });
  deps.aborted = () => log.some(([n]) => n === "terminal.send_key");
  const r = await insertRewrite(deps, job);
  assert.match(r.message, /^Cancelled while clearing the composer; it may be partly cleared\./);
  assert.ok(!log.some(([n]) => n === "terminal.paste"));
});

test("Esc after the paste still confirms and restores the clipboard", async () => {
  const { deps, log, state } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ REWRITE")] });
  deps.aborted = () => log.some(([n]) => n === "terminal.paste");
  assert.deepEqual(await insertRewrite(deps, job), { ok: true });
  assert.equal(state.clipboard, "old");
});

test("a partly cleared composer sharing a word with the draft is not cleared, ghost text is", async () => {
  const draft = { text: "fix it now" };
  const partly = setup({ screens: [claudeScreen("❯ fix it now"), claudeScreen("❯ fix now")] });
  assert.equal((await insertRewrite(partly.deps, { ...job, draft })).ok, false);
  assert.ok(!partly.log.some(([n]) => n === "terminal.paste"));
  const d2 = { text: "fix the flaky login test" };
  const shares = setup({ screens: [claudeScreen("❯ fix the flaky login test"), claudeScreen("❯ run the tests")] });
  assert.equal((await insertRewrite(shares.deps, { ...job, draft: d2 })).ok, false);
  const ghost = setup({ screens: [claudeScreen("❯ fix the flaky login test"), claudeScreen("❯ summarize recent commits"), claudeScreen("❯ summarize recent commits"), claudeScreen("❯ REWRITE")] });
  assert.equal((await insertRewrite(ghost.deps, { ...job, draft: d2 })).ok, true);
});

test("the paste poll sees a collapsed paste while the footer says 'paste again to expand'", async () => {
  const rule = "─".repeat(187);
  const chip = {
    code: 0,
    stdout: JSON.stringify({ complete: true, how: "screen", text: ["output", rule, "❯ [Pasted text #1 +7 lines]", rule,
      "  Sonnet 5.5 v2.1.353 ~/vscode/dotfiles main 5h:17% 7d:70% $0.00 3m28s", "  paste again to expand"].join("\n") }),
  };
  const { deps } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, chip] });
  assert.equal((await insertRewrite(deps, { ...job, prompt: "line one\nline two" })).ok, true);
});

test("a leftover paste chip is never ghost text", async () => {
  const chip = setup({ screens: [draftScreen, claudeScreen("❯ [Pasted text #1 +7 lines]")] });
  assert.equal((await insertRewrite(chip.deps, job)).ok, false);
  assert.ok(!chip.log.some(([n]) => n === "terminal.paste"));
});

// ---------------------------------------------------------------------------
// OpenCode insertRewrite
// ---------------------------------------------------------------------------

const opencodeScreen = (...rows) => ({
  code: 0,
  stdout: JSON.stringify({
    complete: true,
    how: "screen",
    text: [
      "  ┃  earlier message",
      "",
      ...rows,
      "  ┃  Build auto · Gemini 4 Neon Vertex",
      "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
      "     tab agents  ctrl+p commands",
    ].join("\n"),
  }),
});

const opencodeJob = { terminal: "t1", kind: "opencode", draft: DRAFT, prompt: "REWRITE" };

test("opencode session view: clears draft, pastes short rewrite, confirms via head text, restores clipboard", async () => {
  const before = opencodeScreen("  ┃  fix it", "  ┃  now");
  const empty = opencodeScreen("  ┃");
  const pasted = opencodeScreen("  ┃  REWRITE");
  const { deps, state } = setup({ screens: [before, empty, empty, pasted] });
  const r = await insertRewrite(deps, opencodeJob);
  assert.deepEqual(r, { ok: true });
  assert.equal(state.clipboard, "old");
});

test("opencode home view: clears to placeholder, confirms collapsed paste chip, restores clipboard", async () => {
  const before = opencodeScreen("  ┃  fix it", "  ┃  now");
  const placeholder = opencodeScreen('  ┃  Ask anything… "Fix broken tests"');
  const collapsed = opencodeScreen("  ┃  [Pasted ~5 lines]");
  const longPrompt = "line 1\nline 2\nline 3\nline 4\nline 5";
  const { deps, state } = setup({ screens: [before, placeholder, placeholder, collapsed] });
  const r = await insertRewrite(deps, { ...opencodeJob, prompt: longPrompt });
  assert.deepEqual(r, { ok: true });
  assert.equal(state.clipboard, "old");
});

test("opencode placeholder collision guard: draft containing home placeholder verbatim is not treated as cleared", async () => {
  const placeholderText = 'Ask anything… "Fix broken tests"';
  const text = `please ${placeholderText} now`;
  const before = opencodeScreen(`  ┃  ${text}`);
  const after = opencodeScreen(`  ┃  ${placeholderText}`);
  const { deps, log } = setup({ screens: [before, after] });
  const r = await insertRewrite(deps, { ...opencodeJob, draft: { text } });
  assert.equal(r.ok, false);
  assert.ok(!log.some(([n]) => n === "terminal.paste"));
});

test("opencode leftover [Pasted ~5 lines] chip is never treated as ghost text", async () => {
  const before = opencodeScreen("  ┃  fix it", "  ┃  now");
  const leftover = opencodeScreen("  ┃  [Pasted ~5 lines]");
  const { deps, log } = setup({ screens: [before, leftover] });
  const r = await insertRewrite(deps, opencodeJob);
  assert.equal(r.ok, false);
  assert.ok(!log.some(([n]) => n === "terminal.paste"));
});

test("waits for a delayed clipboard write to become readable before pasting", async () => {
  const { deps, log, state } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ REWRITE")] });
  let written = false;
  let polls = 0;
  const origWrite = deps.writeClipboard;
  deps.writeClipboard = (t) => {
    if (t === "REWRITE") written = true;
    origWrite(t);
  };
  deps.readClipboard = () => {
    state.events.push("readClip");
    if (!written) return "old";
    polls++;
    return polls >= 2 ? state.clipboard : "old";
  };
  deps.sleep = async (ms) => {
    state.events.push(`sleep:${ms}`);
  };
  const r = await insertRewrite(deps, job);
  assert.deepEqual(r, { ok: true });
  assert.equal(polls, 2);
  assert.equal(state.clipboard, "old");
  const clipIdx = state.events.indexOf("clip");
  const pasteIdx = state.events.indexOf("terminal.paste");
  assert.deepEqual(state.events.slice(clipIdx + 1, pasteIdx), ["sleep:80", "readClip", "sleep:80", "readClip", "focused"]);
  assert.ok(log.some(([n]) => n === "terminal.paste"));
});

test("refuses to paste when the clipboard never reflects the rewrite", async () => {
  const plain = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ REWRITE")] });
  let plainPolls = 0;
  plain.deps.readClipboard = () => {
    if (plain.log.some(([n]) => n === "clip")) plainPolls++;
    return "old";
  };
  const r1 = await insertRewrite(plain.deps, job);
  assert.equal(r1.ok, false);
  assert.equal(r1.message, "Could not update the clipboard. Nothing was pasted.");
  assert.equal(plainPolls, 10);
  assert.ok(!plain.log.some(([n]) => n === "terminal.paste"));

  const secret = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ use SECRETVALUE")] });
  let secretPolls = 0;
  secret.deps.readClipboard = () => {
    if (secret.log.some(([n]) => n === "clip")) secretPolls++;
    return "old";
  };
  const r2 = await insertRewrite(secret.deps, { ...job, prompt: "use SECRETVALUE", hasSecrets: true });
  assert.equal(r2.ok, false);
  assert.match(r2.message, /Could not update the clipboard\. Nothing was pasted\./);
  assert.match(r2.message, /holds secrets/);
  assert.equal(secretPolls, 10);
  assert.ok(!secret.log.some(([n]) => n === "terminal.paste"));
  assert.equal(secret.state.clipboard, "old");
});

test("Esc during the clipboard flush wait aborts before pasting and restores secrets", async () => {
  const secret = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ use SECRETVALUE")] });
  let abortNow = false;
  const origWrite = secret.deps.writeClipboard;
  secret.deps.writeClipboard = (t) => {
    origWrite(t);
    if (t === "use SECRETVALUE") abortNow = true;
  };
  secret.deps.aborted = () => abortNow;
  const r = await insertRewrite(secret.deps, { ...job, prompt: "use SECRETVALUE", hasSecrets: true });
  assert.equal(r.ok, false);
  assert.match(r.message, /^Cancelled\./);
  assert.ok(!secret.log.some(([n]) => n === "terminal.paste"));
  assert.equal(secret.state.clipboard, "old");

  const mid = setup({ screens: [draftScreen, emptyScreen, emptyScreen, claudeScreen("❯ use SECRETVALUE")] });
  let ticks = 0;
  let midAbort = false;
  mid.deps.readClipboard = () => {
    if (mid.log.some(([n]) => n === "clip")) {
      ticks++;
      if (ticks === 1) midAbort = true;
    }
    return "old";
  };
  mid.deps.aborted = () => midAbort;
  const r2 = await insertRewrite(mid.deps, { ...job, prompt: "use SECRETVALUE", hasSecrets: true });
  assert.equal(r2.ok, false);
  assert.match(r2.message, /^Cancelled\./);
  assert.ok(!mid.log.some(([n]) => n === "terminal.paste"));
  assert.equal(mid.state.clipboard, "old");
  assert.equal(ticks, 1);
});

test("a prompt with a pasted-text label expands a collapsed paste before restoring the clipboard", async () => {
  const prompt = "[Pasted text #1 +2 lines]\nfix this";
  const chip = claudeScreen("❯ [Pasted text #2 +3 lines]");
  const expanded = claudeScreen("❯ [Pasted text #1 +2 lines]", "  fix this");
  let pastes = 0;
  const { deps, state } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, chip, chip, expanded], clipboard: "old" });
  const run = deps.run;
  deps.run = (name, args) => { if (name === "terminal.paste") pastes++; return run(name, args); };
  const r = await insertRewrite(deps, { ...job, prompt });
  assert.equal(r.ok, true);
  assert.equal(pastes, 2);
  assert.equal(state.clipboard, "old");
});

test("a prompt with a pasted-text label fails when the paste stays collapsed", async () => {
  const prompt = "[Pasted text #1 +2 lines]\nfix this";
  const chip = claudeScreen("❯ [Pasted text #2 +3 lines]");
  let pastes = 0;
  const { deps, state } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, chip], clipboard: "old" });
  const run = deps.run;
  deps.run = (name, args) => { if (name === "terminal.paste") pastes++; return run(name, args); };
  const r = await insertRewrite(deps, { ...job, prompt });
  assert.equal(r.ok, false);
  assert.match(r.message, /stayed collapsed/);
  assert.equal(pastes, 2);
  assert.equal(state.clipboard, prompt);
});

test("a prompt starting with a pasted-text label is not accepted while only a chip shows", async () => {
  const prompt = "[Pasted text #1 +2 lines] fix this";
  const chip = claudeScreen("❯ [Pasted text #2 +3 lines]");
  const expanded = claudeScreen("❯ [Pasted text #1 +2 lines] fix this");
  let pastes = 0;
  const { deps } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, chip, expanded] });
  const run = deps.run;
  deps.run = (name, args) => { if (name === "terminal.paste") pastes++; return run(name, args); };
  const r = await insertRewrite(deps, { ...job, prompt });
  assert.equal(r.ok, true);
  assert.equal(pastes, 2);
});

test("a collapsed labeled paste stops when focus is lost before the second paste", async () => {
  const prompt = "[Pasted text #1 +2 lines]\nfix this";
  const chip = claudeScreen("❯ [Pasted text #2 +3 lines]");
  let pastes = 0;
  const { deps, log } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, chip], clipboard: "old" });
  const run = deps.run;
  deps.run = (name, args) => { if (name === "terminal.paste") pastes++; return run(name, args); };
  deps.focused = () => (pastes >= 1 ? { terminal: "t2", shown: null } : { terminal: "t1", shown: null });
  const r = await insertRewrite(deps, { ...job, prompt });
  assert.equal(r.ok, false);
  assert.match(r.message, /stayed collapsed/);
  assert.equal(pastes, 1);
  const focusAfterPaste = log.filter(([n], i) => n === "pane.focus" && log.slice(0, i).some(([m]) => m === "terminal.paste"));
  assert.deepEqual(focusAfterPaste, []);
});

test("a collapsed labeled paste stops when the clipboard changed before the second paste", async () => {
  const prompt = "[Pasted text #1 +2 lines]\nfix this";
  const chip = claudeScreen("❯ [Pasted text #2 +3 lines]");
  let pastes = 0;
  const { deps, state } = setup({ screens: [draftScreen, emptyScreen, emptyScreen, chip], clipboard: "old" });
  const run = deps.run;
  deps.run = (name, args) => { if (name === "terminal.paste") pastes++; return run(name, args); };
  deps.readClipboard = () => (pastes >= 1 ? "someone else" : state.clipboard);
  const r = await insertRewrite(deps, { ...job, prompt });
  assert.equal(r.ok, false);
  assert.match(r.message, /stayed collapsed/);
  assert.equal(pastes, 1);
});
