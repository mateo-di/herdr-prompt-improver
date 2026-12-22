import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createStore, STATES, RESTARTED, originalPreview, entryNotes, canUndo, canInsert, holdReason, settleJob, undoJob, insertJob, settleOwned, expireJobs, APPLY_LIMIT_MS, RUNNER_STALE_MS, UNCLAIMED_LIMIT_MS,
} from "../mods/prompt-improver/jobs.js";

const add = (s, over = {}) => s.add({ terminal: "t1", kind: "claude", label: "repo", original: "draft", state: "running", ...over });
const ok = (text = "NEW") => async () => ({ ok: true, message: "Inserted.", cleared: true, snapshot: { text } });
const deps = (replace) => ({ replace, persist() { deps.persisted++; }, now: () => 500 });
deps.persisted = 0;
const input = (over = {}) => ({ prompt: "NEW", changes: "c", warnings: [], hold: null, draft: { text: "draft", layout: "draft" }, now: 400, ...over });

test("states are exactly the design's eight, and active is running plus applying", () => {
  assert.deepEqual([...STATES].sort(), ["applied", "applying", "cancelled", "dismissed", "error", "ready", "running", "undone"]);
  const s = createStore();
  for (const state of STATES) add(s, { state });
  assert.deepEqual(s.active().map((j) => j.state).sort(), ["applying", "running"]);
});

test("store lists newest first, trims to the limit and updates", () => {
  let t = 100;
  const s = createStore({ now: () => ++t, limit: 3 });
  const a = add(s, { label: "a" });
  const b = add(s, { terminal: "t2" });
  assert.deepEqual(s.list().map((j) => j.id), [b.id, a.id]);
  assert.equal(s.update(a.id, { prompt: "p" }).prompt, "p");
  assert.equal(s.forTerminal("t2").length, 1);
  add(s, { state: "ready" }); add(s, { state: "ready" });
  assert.equal(s.list().length, 3);
  assert.ok(s.get(b.id), "a running job is never trimmed");
});

test("transition is a synchronous claim: the second claimer loses", () => {
  const s = createStore();
  const j = add(s);
  assert.equal(s.transition(j.id, ["running"], "running", { claim: true }), true);
  assert.equal(s.transition(j.id, ["ready"], "dismissed"), false);
  assert.equal(s.transition(j.id, ["running"], "cancelled"), true);
  assert.equal(s.transition(j.id, ["running"], "error"), false);
  assert.equal(s.get(j.id).state, "cancelled");
  assert.equal(s.transition("nope", ["running"], "error"), false);
});

test("the last registered runner wins and closing an older one leaves it", () => {
  const s = createStore();
  const f1 = () => 1;
  const f2 = () => 2;
  const t1 = s.setRunner(f1);
  const t2 = s.setRunner(f2);
  assert.equal(s.runner(), f2);
  assert.equal(s.clearRunner(t1), true);
  assert.equal(s.runner(), f2);
  assert.equal(s.clearRunner(t2), true);
  assert.equal(s.runner(), null);
  assert.equal(s.clearRunner(t2), false);
});

test("closing the newest window hands over to the one before it", () => {
  const s = createStore();
  const f1 = () => 1;
  s.setRunner(f1);
  const t2 = s.setRunner(() => 2);
  assert.equal(s.clearRunner(t2), true);
  assert.equal(s.runner(), f1);
});

test("version() grows with every change and not with reads", () => {
  const s = createStore();
  const v0 = s.version();
  const j = add(s);
  const v1 = s.version();
  assert.ok(v1 > v0);
  s.list(); s.get(j.id); s.active();
  assert.equal(s.version(), v1);
  s.transition(j.id, ["running"], "cancelled");
  assert.ok(s.version() > v1);
});

test("serialize never contains secrets, the redactor, the request or the seen text", () => {
  const s = createStore();
  const j = add(s, {
    original: "use [[SECRET_1]]", prompt: "p", hasSecrets: true, warnings: ["w"],
    secret: { redactor: { restore: () => "x" }, redactedDraft: "d", draft: "sk-live-REALSECRET", layout: "sk-live-REALSECRET" },
    seen: "sk-live-REALSECRET composer", request: { terminal: "t1", cwd: "/home/me/private" }, claim: true,
  });
  const text = s.serialize(50);
  for (const bad of ["REALSECRET", "/home/me/private", "redactor", "composer", "claim", "request", "seen", "secret\""]) {
    assert.ok(!text.includes(bad), bad);
  }
  const saved = JSON.parse(text);
  assert.deepEqual(Object.keys(saved[0]).sort(), [
    "changes", "endedAt", "hasSecrets", "id", "kind", "label", "model", "original", "prompt",
    "reason", "startedAt", "state", "terminal", "warnings",
  ]);
  assert.equal(saved[0].id, j.id);
  assert.equal(s.serialize(0), "[]");
  add(s); add(s);
  assert.equal(JSON.parse(s.serialize(2)).length, 2);
});

test("load drops malformed entries and unknown states, and interrupts unfinished jobs", () => {
  const s = createStore({ now: () => 900 });
  s.load([
    null, 5, [], { id: "", terminal: "t", kind: "claude", state: "ready" },
    { id: "a", terminal: "t", kind: "claude", state: "weird" },
    { id: "b", terminal: "t", kind: "claude", state: "running", original: "o" },
    { id: "c", terminal: "t", kind: "codex", state: "applying" },
    { id: "d", terminal: "t", kind: "codex", state: "ready", prompt: "p", secret: { draft: "x" }, request: {} },
    { id: "d", terminal: "t", kind: "codex", state: "ready" },
  ]);
  const jobs = s.list();
  assert.deepEqual(jobs.map((j) => j.id).sort(), ["b", "c", "d"]);
  assert.deepEqual([s.get("b").state, s.get("b").reason], ["error", RESTARTED]);
  assert.equal(s.get("c").state, "error");
  assert.equal(s.get("d").state, "ready");
  assert.equal(s.get("d").secret, null);
  assert.equal(s.get("d").request, null);
  s.load("garbage");
  assert.equal(s.list().length, 3);
});

test("holdReason: confirm, placeholders, secrets, warnings and a missing helper hold; otherwise null", () => {
  const base = { replace: "auto", warnings: [], hasSecrets: false, unknownPlaceholders: false, helper: true };
  assert.equal(holdReason(base), null);
  assert.match(holdReason({ ...base, replace: "confirm" }), /Confirm/);
  assert.match(holdReason({ ...base, unknownPlaceholders: true }), /placeholders/);
  assert.match(holdReason({ ...base, hasSecrets: true }), /secrets/);
  assert.match(holdReason({ ...base, warnings: ["dropped a path"] }), /dropped a path/);
  assert.match(holdReason({ ...base, helper: false }), /python3|helper/);
  assert.equal(holdReason({ ...base, replace: "confirm", warnings: ["w"], hasSecrets: true }) !== null, true);
});

test("settleJob with a hold leaves the job ready and sends nothing", async () => {
  const s = createStore();
  const j = add(s);
  let called = false;
  const r = await settleJob(s, deps(async () => (called = true)), j.id, input({ hold: "Confirm before replacing." }));
  assert.equal(r, "ready");
  assert.equal(called, false);
  const got = s.get(j.id);
  assert.deepEqual([got.state, got.reason, got.prompt], ["ready", "Confirm before replacing.", "NEW"]);
});

test("settleJob in auto saves, goes through applying, and records what the composer showed", async () => {
  const s = createStore();
  const j = add(s);
  deps.persisted = 0;
  let during;
  const r = await settleJob(s, deps(async (a) => {
    during = s.get(j.id).state;
    assert.deepEqual(a, { draft: { text: "draft", layout: "draft" }, prompt: "NEW" });
    return { ok: true, snapshot: { text: "NEW" } };
  }), j.id, input());
  assert.equal(r, "applied");
  assert.equal(during, "applying");
  assert.equal(deps.persisted, 1);
  assert.deepEqual([s.get(j.id).state, s.get(j.id).seen], ["applied", "NEW"]);
});

test("settleJob maps a changed draft to ready, and a failure to error pointing at Prompts", async () => {
  const s = createStore();
  const a = add(s);
  assert.equal(await settleJob(s, deps(async () => ({ ok: false, changed: true, cleared: false, message: "x" })), a.id, input()), "ready");
  assert.match(s.get(a.id).reason, /draft changed/);
  const b = add(s);
  assert.equal(await settleJob(s, deps(async () => ({ ok: false, cleared: false, message: "Could not confirm." })), b.id, input()), "error");
  assert.match(s.get(b.id).reason, /Could not confirm\. The original draft is in Prompts\./);
  const c = add(s);
  assert.equal(await settleJob(s, deps(async () => { throw new Error("boom"); }), c.id, input()), "error");
  assert.match(s.get(c.id).reason, /in Prompts/);
});

test("settleJob after a cancel during the rewrite drops the result and sends nothing", async () => {
  const s = createStore();
  const j = add(s);
  s.transition(j.id, ["running"], "cancelled", { reason: "Cancelled." });
  let called = false;
  assert.equal(await settleJob(s, deps(async () => (called = true)), j.id, input()), null);
  assert.equal(called, false);
  assert.equal(await settleJob(s, deps(async () => (called = true)), j.id, input({ hold: "x" })), null);
  assert.equal(s.get(j.id).state, "cancelled");
  assert.equal(s.get(j.id).prompt, "");
});

test("a job interrupted while applying says the original is in Prompts; one running is just interrupted", () => {
  const s = createStore();
  const a = add(s, { state: "applying", owner: "A" });
  const b = add(s, { owner: "A" });
  const c = add(s, { state: "ready", owner: "A" });
  settleOwned(s, "A", 777);
  assert.equal(s.get(a.id).state, "error");
  assert.match(s.get(a.id).reason, /in Prompts/);
  assert.deepEqual([s.get(b.id).state, s.get(b.id).reason], ["error", "interrupted"]);
  assert.equal(s.get(c.id).state, "ready");
  assert.equal(s.get(a.id).endedAt, 777);
});

test("undo reads a fresh composer, refuses when it changed, then puts the original back", async () => {
  const s = createStore();
  const j = add(s, { state: "applied", seen: "NEW", prompt: "NEW", original: "line 1\nline 2" });
  let replaced = false;
  const refused = await undoJob(s, { composer: async () => ({ text: "NEW and more" }), replace: async () => (replaced = true) }, j.id);
  assert.equal(refused.ok, false);
  assert.equal(replaced, false);
  assert.equal(s.get(j.id).state, "applied");
  assert.equal((await undoJob(s, { composer: async () => null, replace: async () => (replaced = true) }, j.id)).ok, false);
  assert.equal((await undoJob(s, { composer: async () => ({ empty: true, text: "" }), replace: async () => (replaced = true) }, j.id)).ok, false);
  assert.equal(replaced, false);
  let args;
  const done = await undoJob(s, {
    composer: async () => ({ text: "NEW" }),
    replace: async (a) => ((args = a), { ok: true }),
  }, j.id);
  assert.equal(done.ok, true);
  assert.deepEqual(args, { draft: { text: "NEW", layout: "NEW" }, prompt: "line 1\nline 2" });
  assert.equal(s.get(j.id).state, "undone");
});

test("a failed undo goes back to applied with the reason; secrets and other states are refused", async () => {
  const s = createStore();
  const j = add(s, { state: "applied", seen: "NEW", prompt: "NEW" });
  const r = await undoJob(s, { composer: async () => ({ text: "NEW" }), replace: async () => ({ ok: false, message: "no" }) }, j.id);
  assert.equal(r.ok, false);
  assert.deepEqual([s.get(j.id).state, s.get(j.id).reason], ["applied", "Undo failed: no"]);
  const sec = add(s, { state: "applied", seen: "x", hasSecrets: true });
  assert.equal((await undoJob(s, { composer: async () => ({ text: "x" }), replace: async () => ({ ok: true }) }, sec.id)).ok, false);
  const run = add(s);
  assert.equal((await undoJob(s, { composer: async () => ({ text: "x" }), replace: async () => ({ ok: true }) }, run.id)).ok, false);
});

test("insertJob puts the improved text into an empty composer only, never entries with placeholders", async () => {
  const s = createStore();
  const j = add(s, { state: "dismissed", prompt: "NEW", endedAt: 1 });
  const busy = await insertJob(s, { composer: async () => ({ empty: false, text: "x" }), replace: async () => ({ ok: true }) }, j.id);
  assert.equal(busy.ok, false);
  assert.equal(s.get(j.id).state, "dismissed");
  let args;
  const r = await insertJob(s, { composer: async () => ({ empty: true }), replace: async (a) => ((args = a), { ok: true, snapshot: { text: "NEW" } }) }, j.id);
  assert.equal(r.ok, true);
  assert.deepEqual(args, { draft: { text: "" }, prompt: "NEW" });
  assert.deepEqual([s.get(j.id).state, s.get(j.id).seen], ["applied", "NEW"]);
  const ph = add(s, { state: "ready", prompt: "use [[SECRET_1]]" });
  assert.equal((await insertJob(s, { composer: async () => ({ empty: true }), replace: async () => ({ ok: true }) }, ph.id)).ok, false);
  const fail = add(s, { state: "ready", prompt: "P" });
  const f = await insertJob(s, { composer: async () => ({ empty: true }), replace: async () => ({ ok: false, message: "nope" }) }, fail.id);
  assert.equal(f.ok, false);
  assert.deepEqual([s.get(fail.id).state, s.get(fail.id).reason], ["ready", "Insert failed: nope"]);
});

test("the default limit is 500 and trimming never drops a working job", () => {
  const s = createStore();
  const first = add(s);
  for (let i = 0; i < 520; i++) add(s, { state: "dismissed" });
  assert.equal(s.list().length, 500);
  assert.ok(s.get(first.id), "the running job survives");
  const t = createStore({ limit: 2 });
  const a = add(t, { state: "applying" });
  add(t, { state: "ready" });
  add(t, { state: "ready" });
  assert.equal(t.list().length, 2);
  assert.ok(t.get(a.id));
});

test("load merges under jobs already in memory, and generated ids differ between runs", () => {
  let now = 1000;
  const s = createStore({ now: () => now });
  const mem = add(s, { id: "same", prompt: "memory" });
  s.load([
    { id: "same", terminal: "t", kind: "claude", state: "ready", prompt: "disk", startedAt: 1 },
    { id: "old", terminal: "t", kind: "claude", state: "ready", startedAt: 2 },
  ]);
  assert.equal(s.get("same").prompt, "memory");
  assert.ok(s.get("old"));
  assert.equal(s.list().length, 2);
  assert.equal(s.list().at(-1).id, "old");
  now = 2000;
  const later = createStore({ now: () => now });
  assert.notEqual(later.add({ terminal: "t", kind: "claude" }).id, createStore({ now: () => 1000 }).add({ terminal: "t", kind: "claude" }).id);
  assert.ok(mem);
});

test("a saved applying job loads with the Prompts reason", () => {
  const s = createStore();
  s.load([{ id: "a", terminal: "t", kind: "claude", state: "applying" }]);
  assert.equal(s.get("a").reason, "Interrupted while inserting. The original draft is in Prompts.");
});

test("canInsert and canUndo are the one predicate behind the buttons and the functions", () => {
  const base = { prompt: "P", hasSecrets: false, state: "ready" };
  for (const state of ["ready", "applied", "undone", "dismissed", "error"]) assert.equal(canInsert({ ...base, state }), true, state);
  for (const state of ["running", "applying", "cancelled"]) assert.equal(canInsert({ ...base, state }), false, state);
  assert.equal(canInsert({ ...base, prompt: "" }), false);
  assert.equal(canInsert({ ...base, hasSecrets: true }), false);
  assert.equal(canInsert({ ...base, prompt: "[[SECRET_2]]" }), false);
  assert.equal(canUndo({ state: "applied", seen: "x", hasSecrets: false }), true);
  assert.equal(canUndo({ state: "applied", seen: null, hasSecrets: false }), false);
  assert.equal(canUndo({ state: "applied", seen: "x", hasSecrets: true }), false);
  assert.equal(canUndo({ state: "ready", seen: "x", hasSecrets: false }), false);
});

test("insertJob accepts an error entry that has a prompt", async () => {
  const s = createStore();
  const j = add(s, { state: "error", prompt: "P", reason: "boom" });
  const r = await insertJob(s, { composer: async () => ({ empty: true }), replace: async () => ({ ok: true, snapshot: { text: "P" } }) }, j.id);
  assert.equal(r.ok, true);
  assert.equal(s.get(j.id).state, "applied");
});

test("the restart reason is a full sentence", () => {
  assert.equal(RESTARTED, "Interrupted by an app restart. Your original draft is saved here.");
});

test("originalPreview collapses whitespace, caps at 120 and shows the redacted original only", () => {
  assert.equal(originalPreview({ original: "  fix\n\n the   thing\t now " }), "fix the thing now");
  const long = originalPreview({ original: "word ".repeat(100) });
  assert.ok(long.length <= 120 && long.endsWith("…"));
  assert.equal(originalPreview({ original: "" }), "");
  const s = createStore();
  const j = add(s, {
    original: "deploy with [[SECRET_1]] now",
    secret: { draft: "deploy with sk-live-REALSECRET now", layout: "deploy with sk-live-REALSECRET now" },
  });
  const shown = originalPreview(s.get(j.id));
  assert.equal(shown, "deploy with [[SECRET_1]] now");
  assert.ok(!shown.includes("REALSECRET"));
});

test("entryNotes omits a reason that already holds every warning", () => {
  const w = "Added by the rewrite: X";
  assert.deepEqual(entryNotes({ warnings: [w], reason: `The rewrite differs from the draft: ${w}` }), [w]);
  assert.deepEqual(entryNotes({ warnings: [w, "Y"], reason: `differs: ${w}` }), [w, "Y", `differs: ${w}`]);
  assert.deepEqual(entryNotes({ warnings: [], reason: "Boom." }), ["Boom."]);
  assert.deepEqual(entryNotes({ warnings: [w], reason: "" }), [w]);
});

const hold = (draft, prompt, over = {}) => holdReason({ replace: "auto", warnings: [], hasSecrets: false, unknownPlaceholders: false, helper: true, draft, prompt, ...over });

test("a rewrite may not start with a command character the draft did not start with", () => {
  assert.equal(hold("run the tests", "! rm -rf x"), 'The rewrite starts with "!", which the agent may run as a command.');
  for (const c of ["/", "#", "@", "&"]) {
    assert.match(hold("fix it", `  ${c}x fix it`), new RegExp(`starts with "\\${c}"`), c);
    assert.equal(hold(`${c}x fix it`, `${c}x fix it properly`), null, `kept ${c}`);
  }
  assert.match(hold("/review the code", "/deploy the code"), /starts with "\/"/);
  assert.equal(hold("/review the code", "/review everything in the code"), null);
  assert.match(hold("!ls", "!ls -la"), /starts with "!"/);
  assert.equal(hold("!ls", "!ls"), null);
  assert.equal(hold("fix it", "Fix it, please."), null);
});

test("a copy that closes settles its own jobs, running and applying, and no one else's", () => {
  const s = createStore({ now: () => 1 });
  const a = add(s, { owner: "A" });
  const aa = add(s, { owner: "A", state: "applying" });
  const b = add(s, { owner: "B" });
  assert.equal(settleOwned(s, "A", 50), 2);
  assert.deepEqual([s.get(a.id).state, s.get(a.id).reason, s.get(a.id).endedAt], ["error", "interrupted", 50]);
  assert.match(s.get(aa.id).reason, /Interrupted while inserting.*Prompts/);
  assert.equal(s.get(b.id).state, "running");
  assert.equal(settleOwned(s, null), 0);
});

test("an older copy closing after a newer one registered ends only its own jobs", () => {
  const s = createStore();
  const t1 = s.setRunner();
  const old = add(s, { owner: "old" });
  s.setRunner();
  const fresh = add(s, { owner: "new" });
  assert.equal(s.clearRunner(t1), true);
  settleOwned(s, "old");
  assert.equal(s.get(old.id).state, "error");
  assert.equal(s.get(fresh.id).state, "running");
});

test("the newer copy closing while the older still works leaves the older job running", () => {
  const s = createStore();
  const old = add(s, { owner: "old" });
  add(s, { owner: "new" });
  settleOwned(s, "new");
  assert.equal(s.get(old.id).state, "running");
});

test("a panel copy that closes mid-undo ends the undo, and the late result changes nothing", async () => {
  const s = createStore();
  const j = add(s, { state: "applied", seen: "NEW", prompt: "NEW", original: "orig" });
  let finish;
  const pending = undoJob(s, {
    owner: "panel", composer: async () => ({ text: "NEW" }), replace: () => new Promise((r) => (finish = r)),
  }, j.id);
  await new Promise((r) => setImmediate(r));
  assert.equal(s.get(j.id).state, "applying");
  settleOwned(s, "panel", 9);
  assert.equal(s.get(j.id).state, "error");
  finish({ ok: true });
  assert.equal((await pending).ok, false);
  assert.equal(s.get(j.id).state, "error");
});

test("a job applying longer than the limit becomes an error, and a late result changes nothing", async () => {
  let t = 1000;
  const s = createStore({ now: () => t });
  const j = add(s, { state: "applied", seen: "NEW", prompt: "NEW", original: "orig" });
  let finish;
  const pending = undoJob(s, { composer: async () => ({ text: "NEW" }), replace: () => new Promise((r) => (finish = r)) }, j.id);
  await new Promise((r) => setImmediate(r));
  t += APPLY_LIMIT_MS;
  assert.equal(expireJobs(s, t), 0);
  t += 1;
  assert.equal(expireJobs(s, t), 1);
  assert.match(s.get(j.id).reason, /too long.*Prompts/);
  finish({ ok: true });
  await pending;
  assert.equal(s.get(j.id).state, "error");
});

test("undoJob and insertJob say so when the terminal cannot be read", async () => {
  const s = createStore();
  const u = add(s, { state: "applied", seen: "NEW", prompt: "NEW" });
  const i = add(s, { state: "ready", prompt: "NEW" });
  const d = { composer: async () => null, replace: async () => ({ ok: true }) };
  assert.equal((await undoJob(s, d, u.id)).message, "Could not read the terminal.");
  assert.equal((await insertJob(s, d, i.id)).message, "Could not read the terminal.");
});

test("load skips entries whose terminal id is not a plain id", () => {
  const s = createStore();
  const e = (id, terminal) => ({ id, terminal, kind: "claude", label: "r", state: "ready", original: "o", prompt: "p" });
  s.load([e("a", "t1:2"), e("b", "t1\n"), e("c", "-x"), e("d", "a b"), e("e", "")]);
  assert.deepEqual(s.list().map((j) => j.id), ["a"]);
});

import { redactedOriginal, createRedactor } from "../mods/prompt-improver/improver.js";

test("a stored original never holds a secret, wrapped or not, nor a placeholder Undo could paste", () => {
  const cases = [
    ["run deploy --password\nhunter2verysecret", "hunter2verysecret"],
    ["use header Authorization: Bearer\nabcdefghijklmnopqrstuvwxyz0123", "abcdefghijklmnopqrstuvwxyz0123"],
    ['password: "correct horse\nbattery staple" ok', "battery"],
  ];
  for (const [laid, secret] of cases) {
    const s = createStore();
    const j = add(s, { state: "applied", seen: "NEW", prompt: "NEW" });
    const { text, extra } = redactedOriginal(createRedactor(), laid.replace(/\n/g, " "), laid);
    s.update(j.id, { original: text, hasSecrets: true });
    assert.equal(s.serialize(50).includes(secret), false, laid);
    assert.equal(canUndo(s.get(j.id)), false);
    assert.equal(extra, false);
  }
  const { text, extra } = redactedOriginal(createRedactor(), "see the notes", "token: abcdefgh1234");
  const s = createStore();
  const j = add(s, { state: "applied", seen: "NEW", prompt: "NEW", original: text, hasSecrets: extra });
  assert.equal(canUndo(s.get(j.id)), false);
  assert.equal(s.serialize(50).includes("abcdefgh1234"), false);
});

test("a history that cannot be saved stops the replacement before anything is cleared", async () => {
  const s = createStore();
  const j = add(s);
  let replaced = false;
  const r = await settleJob(s, { replace: async () => (replaced = true), persist: () => false, now: () => 5 }, j.id, input());
  assert.equal(r, "ready");
  assert.equal(replaced, false);
  assert.equal(s.get(j.id).reason, "The history could not be saved, so nothing was replaced.");
});

test("a replacement that finds the terminal changed to another agent leaves the job ready with its reason", async () => {
  const s = createStore();
  const j = add(s);
  const r = await settleJob(s, { replace: async () => ({ ok: false, stale: true, message: "That terminal no longer runs claude; nothing was changed." }), persist() {} }, j.id, input());
  assert.deepEqual([r, s.get(j.id).state, s.get(j.id).reason], ["ready", "ready", "That terminal no longer runs claude; nothing was changed."]);
});

function runners(n = 2) {
  const clock = { t: 1000 };
  const s = createStore({ now: () => clock.t });
  const fns = Array.from({ length: n }, (_, i) => () => i);
  const tokens = fns.map((f) => s.setRunner(f));
  return { s, clock, fns, tokens };
}

// Time passes in 200 ms beats; the given runners beat on every step.
function live(clock, s, tokens, ms) {
  for (let spent = 0; spent < ms; spent += 200) {
    clock.t += Math.min(200, ms - spent);
    for (const t of tokens) s.beatRunner(t);
  }
}

test("a runner that stopped beating is skipped for the one before it, and returns on its next beat", () => {
  const { s, clock, fns, tokens } = runners();
  assert.equal(s.runner(), fns[1]);
  clock.t += RUNNER_STALE_MS - 1;
  s.beatRunner(tokens[0]);
  assert.equal(s.runner(), fns[1]);
  clock.t += 2;
  assert.equal(s.runner(), fns[0]);
  s.beatRunner(tokens[1]);
  assert.equal(s.runner(), fns[1]);
});

test("with every runner silent there is none", () => {
  const { s, clock } = runners();
  clock.t += RUNNER_STALE_MS + 1;
  assert.equal(s.runner(), null);
});

test("a plain beat does not bump the version, a change of runner does, so the survivor picks up", () => {
  const { s, clock, tokens } = runners();
  const v = s.version();
  clock.t += 100;
  s.beatRunner(tokens[0]);
  s.beatRunner(tokens[1]);
  assert.equal(s.version(), v);
  live(clock, s, [tokens[0]], RUNNER_STALE_MS + 1);
  assert.equal(s.version(), v + 1, "the older copy took over");
  s.beatRunner(tokens[0]);
  assert.equal(s.version(), v + 1);
  s.beatRunner(tokens[1]);
  assert.equal(s.version(), v + 2, "the newer one came back");
});

test("a job handed to a dead runner is noticed by the survivor, and an unclaimed one expires", () => {
  const { s, clock, fns, tokens } = runners();
  const j = add(s, { request: { terminal: "t1" } });
  let seen = s.version();
  live(clock, s, [tokens[0]], RUNNER_STALE_MS + 1);
  assert.notEqual(s.version(), seen);
  assert.equal(s.runner(), fns[0]);
  assert.equal(s.get(j.id).claim, false);
  clock.t += UNCLAIMED_LIMIT_MS;
  assert.equal(expireJobs(s, clock.t), 1);
  assert.equal(s.get(j.id).state, "error");
  assert.match(s.get(j.id).reason, /never started.*not touched/);
});

test("a claimed running job is not expired by the unclaimed limit", () => {
  const { s, clock } = runners(1);
  const j = add(s, { request: { terminal: "t1" } });
  s.transition(j.id, ["running"], "running", { claim: true });
  clock.t += UNCLAIMED_LIMIT_MS * 10;
  assert.equal(expireJobs(s, clock.t), 0);
  assert.equal(s.get(j.id).state, "running");
});

const claimed = (s, owner) => {
  const j = add(s, { request: { terminal: "t1" } });
  s.transition(j.id, ["running"], "running", { claim: true, owner });
  return j;
};
const copies = () => {
  const clock = { t: 1000 };
  const s = createStore({ now: () => clock.t });
  const a = s.setRunner(() => "A", "A");
  const b = s.setRunner(() => "B", "B");
  return { s, clock, a, b };
};

test("a claimed job of a vanished owner ends as interrupted while another copy beats", () => {
  const { s, clock, a } = copies();
  const j = claimed(s, "B");
  live(clock, s, [a], RUNNER_STALE_MS + 1);
  assert.equal(expireJobs(s, clock.t), 1);
  assert.deepEqual([s.get(j.id).state, s.get(j.id).reason], ["error", "Improving was interrupted, so your draft was not touched."]);
});

test("a claimed job of a live owner is not ended however long it runs", () => {
  const { s, clock, a, b } = copies();
  const j = claimed(s, "B");
  live(clock, s, [a, b], 10 * 60 * 1000);
  assert.equal(expireJobs(s, clock.t), 0);
  assert.equal(s.get(j.id).state, "running");
});

test("a claimed job whose owner has no runner entry, or no owner, is left alone", () => {
  const { s, clock, a } = copies();
  const x = claimed(s, "gone");
  const y = claimed(s, null);
  live(clock, s, [a], RUNNER_STALE_MS * 3);
  assert.equal(expireJobs(s, clock.t), 0);
  assert.deepEqual([s.get(x.id).state, s.get(y.id).state], ["running", "running"]);
});

test("after a gap in all beats the first copy to wake does not end the other's job, until another stale period passes", () => {
  const { s, clock, a, b } = copies();
  const j = claimed(s, "B");
  clock.t += 10 * 60 * 1000; // a suspend
  s.beatRunner(a);
  assert.equal(expireJobs(s, clock.t), 0);
  s.beatRunner(b);
  live(clock, s, [a, b], RUNNER_STALE_MS * 2);
  assert.equal(expireJobs(s, clock.t), 0, "B is beating again");
  live(clock, s, [a], RUNNER_STALE_MS + 1);
  assert.equal(expireJobs(s, clock.t), 1, "B never beat again");
  assert.equal(s.get(j.id).state, "error");
});

test("a late result on a job ended as interrupted replaces nothing", async () => {
  const { s, clock, a } = copies();
  const j = claimed(s, "B");
  live(clock, s, [a], RUNNER_STALE_MS + 1);
  expireJobs(s, clock.t);
  let replaced = false;
  const r = await settleJob(s, { replace: async () => (replaced = true), persist() {} }, j.id, input());
  assert.equal(r, null);
  assert.equal(replaced, false);
  assert.equal(s.get(j.id).state, "error");
});

test("canInsert refuses prompts that hold pasted-text labels and insertJob explains why", async () => {
  const s = createStore();
  const j = add(s, { state: "ready", prompt: "fix [Pasted text #1 +2 lines] now" });
  assert.equal(canInsert(s.get(j.id)), false);
  const r = await insertJob(s, { composer: async () => ({ empty: true }), replace: async () => ({ ok: true }) }, j.id);
  assert.equal(r.ok, false);
  assert.equal(r.message, "This entry holds pasted text that is no longer in the composer; copy it instead.");
});
