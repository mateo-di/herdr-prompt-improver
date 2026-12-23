import { test } from "node:test";
import assert from "node:assert/strict";
import { APPLY_LIMIT_MS } from "../mods/prompt-improver/jobs.js";
import { replaceInBackground, rowsOf, DEADLINE_MS } from "../mods/prompt-improver/insert.js";
import { readComposer, CLEAR_FRAME, toBase64 } from "../mods/prompt-improver/improver.js";

function screenText(kind, text) {
  if (kind === "opencode") {
    const lines = text ? text.split("\n") : [""];
    return [
      ...lines.map((l) => (l ? `  ┃  ${l}` : "  ┃")),
      "  ┃  Build auto · Gemini 4 Neon Vertex",
      "  ╹" + "▀".repeat(38),
      "     tab agents  ctrl+p commands",
    ].join("\n");
  }
  if (kind === "codex") {
    const lines = text ? text.split("\n") : [""];
    return [...lines.map((l, i) => (i ? `  ${l}` : (l ? `› ${l}` : "› "))), "  GPT-6.2-Sol medium · /tmp/probe", "             ⚠ 3 warnings · f2 to view"].join("\n");
  }
  const lines = text ? text.split("\n") : [""];
  return [
    "output above", "───────────────────", ...lines.map((l, i) => (i ? `  ${l}` : (l ? `❯ ${l}` : "❯ "))), "───────────────────",
    "  Opus 5.5 v2.1.308 /tmp/probe $0.00", "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 2 agents",
  ].join("\n");
}
const result = (text) => ({ code: 0, stdout: JSON.stringify({ complete: true, how: "screen", text }) });
const transientClaude = result(["output above", "❯ still typing", "  more", "  Opus 5.5 v2.1.308 /tmp/probe $0.00"].join("\n"));
const CHIP = "[Pasted text #1 +2 lines]";
const unwrap = (chunk) => chunk.slice("\x1b[200~".length, -"\x1b[201~".length);

// A simulated composer. `clearAfter`: clear frames needed before it empties
// (Infinity: never). `transient`: reads, right after the clear, that fail.
function setup({
  kind = "claude", draft = "fix it now", clearAfter = 12, transient = 0, ignorePaste = false,
  chips = false, chipsStuck = false, doubleFirst = false, doubleAlways = false, failSend = [], flapOnce = false,
} = {}) {
  const s = { text: draft, clearFrames: 0, sends: [], pastes: [], reads: 0, readsAfterClear: 0, cleared: false, glitch: transient };
  const deps = {
    readScreen: async () => {
      s.reads++;
      if (s.cleared) s.readsAfterClear++;
      if (s.cleared && s.glitch > 0) {
        s.glitch--;
        return transientClaude;
      }
      if (flapOnce && s.cleared && s.readsAfterClear === 2) return result(screenText(kind, "stray"));
      return result(screenText(kind, s.text));
    },
    extract: readComposer,
    sleep: async () => {},
    aborted: () => false,
    send: async (_terminal, chunks) => {
      s.sends.push(chunks);
      if (failSend.includes(s.sends.length)) return false;
      for (const chunk of chunks) {
        if (chunk === CLEAR_FRAME) {
          if (++s.clearFrames >= clearAfter) {
            s.text = "";
            s.cleared = true;
          }
          continue;
        }
        const text = unwrap(chunk);
        s.pastes.push(text);
        if (ignorePaste) continue;
        if (chips && !s.text.includes("[Pasted")) s.text = CHIP;
        else if (chips && chipsStuck) s.text = CHIP;
        else if (chips) s.text = text;
        else s.text = doubleAlways || (doubleFirst && s.pastes.length === 1) ? text + text : text;
      }
      return true;
    },
  };
  return { deps, s };
}
const job = (over = {}) => ({ terminal: "t1", kind: "claude", draft: { text: "fix it now" }, prompt: "REWRITE", ...over });
const clears = (s) => s.sends.filter((c) => c.includes(CLEAR_FRAME));

test("the clear is one call of at least 12 separate 7-byte frames, sent once", async () => {
  for (const kind of ["claude", "codex", "opencode"]) {
    const { deps, s } = setup({ kind });
    const r = await replaceInBackground(deps, job({ kind }));
    assert.equal(r.ok, true, `${kind} ${JSON.stringify(r)}`);
    assert.equal(clears(s).length, 1);
    assert.ok(clears(s)[0].length >= 12);
    assert.ok(clears(s)[0].every((f) => f === CLEAR_FRAME && f.length === 7));
    assert.deepEqual(s.pastes, ["REWRITE"]);
    assert.equal(r.cleared, true);
  }
});

test("a multi-row composer gets rows+1 frames", async () => {
  const { deps, s } = setup({ clearAfter: 16 });
  s.text = Array.from({ length: 15 }, (_, i) => `l${i}`).join("\n");
  deps.readScreen = async () =>
    result(["x", "───────────────────", ...(s.text ? s.text.split("\n").map((l, i) => (i ? "  " : "❯ ") + l) : ["❯ "]), "───────────────────", "  Opus 5.5 v2.1.308 /tmp/probe $0.00", "  ⏵⏵ auto mode on (shift+tab to cycle)"].join("\n"));
  const r = await replaceInBackground(deps, job({ draft: { text: s.text.split("\n").join(" ") } }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(clears(s)[0].length, 16);
});

test("two identical cleared reads are required: failed reads and a flapping screen do not count", async () => {
  const a = setup({ transient: 3 });
  assert.equal((await replaceInBackground(a.deps, job())).ok, true);
  assert.equal(clears(a.s).length, 1);
  assert.ok(a.s.readsAfterClear >= 5);
  const b = setup({ flapOnce: true });
  const r = await replaceInBackground(b.deps, job());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(clears(b.s).length, 1);
  assert.ok(b.s.readsAfterClear >= 4);
});

test("a changed draft sends nothing", async () => {
  const { deps, s } = setup({ draft: "something else" });
  const r = await replaceInBackground(deps, job());
  assert.deepEqual([r.ok, r.cleared, r.changed], [false, false, true]);
  assert.deepEqual(s.sends, []);
});

test("a composer that will not clear sends nothing more, not even the original", async () => {
  const { deps, s } = setup({ clearAfter: Infinity });
  const r = await replaceInBackground(deps, job());
  assert.equal(r.ok, false);
  assert.equal(r.cleared, false);
  assert.equal(s.sends.length, 1);
  assert.deepEqual(s.pastes, []);
});

test("a clear that cannot be sent sends nothing more", async () => {
  const { deps, s } = setup({ failSend: [1] });
  const r = await replaceInBackground(deps, job());
  assert.deepEqual([r.ok, r.cleared], [false, false]);
  assert.equal(s.sends.length, 1);
});

test("a prompt paste that fails to send puts the original back, laid out", async () => {
  const { deps, s } = setup({ failSend: [2] });
  const r = await replaceInBackground(deps, job({ draft: { text: "fix it now", layout: "fix it\nnow" } }));
  assert.deepEqual([r.ok, r.cleared], [false, true]);
  assert.equal(s.sends.length, 3);
  assert.deepEqual(s.pastes, ["fix it\nnow"]);
  assert.match(r.message, /put back/);
});

test("a paste that is never seen sends nothing more and never reports ok", async () => {
  const { deps, s } = setup({ ignorePaste: true });
  const r = await replaceInBackground(deps, job());
  assert.equal(r.ok, false);
  assert.match(r.message, /not seen/);
  assert.equal(s.sends.length, 2);
  assert.deepEqual(s.pastes, ["REWRITE"]);
});

test("a first pasted chip is expanded by pasting the same text once more", async () => {
  const prompt = "line one\nline two";
  for (const kind of ["claude", "opencode"]) {
    const { deps, s } = setup({ kind, chips: true });
    const r = await replaceInBackground(deps, job({ kind, prompt }));
    assert.equal(r.ok, true, `${kind} ${JSON.stringify(r)}`);
    assert.deepEqual(s.pastes, [prompt, prompt]);
    assert.equal(clears(s).length, 1);
  }
});

test("Codex is not pasted again for a chip, nor when a doubled paste is seen", async () => {
  const chip = setup({ kind: "codex", chips: true });
  await replaceInBackground(chip.deps, job({ kind: "codex", prompt: "a\nb" }));
  assert.equal(chip.s.pastes.length, 1);
  const dbl = setup({ kind: "codex", doubleAlways: true });
  const r = await replaceInBackground(dbl.deps, job({ kind: "codex" }));
  assert.equal(r.ok, false);
  assert.equal(dbl.s.pastes.length, 1);
  assert.equal(clears(dbl.s).length, 1);
});

test("a doubled paste is repaired once with the same two-read cleared check", async () => {
  const { deps, s } = setup({ doubleFirst: true });
  const r = await replaceInBackground(deps, job());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(s.text, "REWRITE");
  assert.deepEqual(s.pastes, ["REWRITE", "REWRITE"]);
  assert.equal(clears(s).length, 2);
  const again = setup({ doubleAlways: true });
  const r2 = await replaceInBackground(again.deps, job());
  assert.equal(r2.ok, false);
  assert.equal(again.s.pastes.length, 2);
});

test("a repair whose clear does not show cleared sends nothing more", async () => {
  const { deps, s } = setup({ doubleFirst: true });
  const send = deps.send;
  let n = 0;
  deps.send = async (t, chunks) => {
    const ok = await send(t, chunks);
    if (chunks.includes(CLEAR_FRAME) && ++n === 2) s.text = "REWRITEREWRITE";
    return ok;
  };
  const r = await replaceInBackground(deps, job());
  assert.deepEqual([r.ok, r.cleared], [false, false]);
  assert.equal(s.pastes.length, 1);
});

test("control bytes in the rewrite are refused before anything is sent", async () => {
  for (const prompt of ["bad\x1b[31mrewrite", "a\rb", "a\x00b", ""]) {
    const { deps, s } = setup();
    const r = await replaceInBackground(deps, job({ prompt }));
    assert.equal(r.ok, false);
    assert.deepEqual(s.sends, []);
  }
});

test("an empty draft needs an empty composer and sends no clear", async () => {
  const ok = setup({ draft: "" });
  const r = await replaceInBackground(ok.deps, job({ draft: { text: "" } }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(clears(ok.s).length, 0);
  const busy = setup({ draft: "typing" });
  const r2 = await replaceInBackground(busy.deps, job({ draft: { text: "" } }));
  assert.equal(r2.changed, true);
  assert.deepEqual(busy.s.sends, []);
});

test("Esc before anything is sent changes nothing", async () => {
  const { deps, s } = setup();
  deps.aborted = () => true;
  const r = await replaceInBackground(deps, job());
  assert.equal(r.ok, false);
  assert.deepEqual(s.sends, []);
});

test("a send reported as failed but whose paste landed sends nothing more", async () => {
  const { deps, s } = setup();
  const send = deps.send;
  let n = 0;
  deps.send = async (t, chunks) => {
    await send(t, chunks);
    return ++n !== 2; // the paste went out, the helper still reported failure
  };
  const r = await replaceInBackground(deps, job({ draft: { text: "fix it now", layout: "fix it\nnow" } }));
  assert.deepEqual([r.ok, r.cleared], [false, false]);
  assert.match(r.message, /could not be confirmed/);
  assert.equal(s.sends.length, 2);
  assert.deepEqual(s.pastes, ["REWRITE"]);
});

test("toBase64 needs no TextEncoder, which the app's script engine lacks", () => {
  const { TextEncoder } = globalThis;
  delete globalThis.TextEncoder;
  try {
    for (const text of ["", "plain", "\x1b[200~¿qué?\n\t100% 🎉 日本\x1b[201~", "%41", "\x05\x15\x7f\x1b[3~"]) {
      assert.equal(toBase64(text), Buffer.from(text, "utf8").toString("base64"));
    }
    assert.equal(toBase64("a\ud83d"), Buffer.from("a\ufffd").toString("base64"));
  } finally {
    globalThis.TextEncoder = TextEncoder;
  }
});

// Screens of drafts too tall for the pane, as each agent draws them.
const numbered = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `step ${from + i}`);
const claudeLong = [
  "output", "─── ↑ 6 more ─────────────", ...numbered(7, 30).map((l) => `  ${l}`), "─".repeat(40),
  "  Opus 5.6 v2.1.354 /tmp/probe $0.00", "  ⏵⏵ auto mode on (shift+tab to cycle)",
].join("\n");
const codexLong = ["", `› step 5${" ".repeat(60)}↑`, ...numbered(6, 40).map((l) => `  ${l}`)].join("\n");
const opencodeRows = (rows, height) => {
  const box = [...rows.map((l) => `  ┃  ${l}`), "  ┃  Build auto · Gemini 4 Neon Vertex", "  ╹" + "▀".repeat(38), "     tab agents  ctrl+p commands"];
  return [...Array(height - box.length).fill(""), ...box].join("\n");
};

test("a composer with hidden rows is read as clipped, a short one is not", () => {
  const claude = readComposer("claude", result(claudeLong));
  assert.equal(claude.clipped, true);
  assert.ok(claude.text.startsWith("step 7") && claude.text.endsWith("step 30"));
  const codex = readComposer("codex", result(codexLong));
  assert.equal(codex.clipped, true);
  assert.ok(codex.text.startsWith("step 5 step 6") && codex.text.endsWith("step 40"));
  for (const kind of ["claude", "codex"]) {
    assert.equal(readComposer(kind, result(screenText(kind, "fix it"))).clipped, false);
  }
});

test("OpenCode is clipped from the row count it scrolls at, for each pane height", () => {
  // Pane height → draft rows OpenCode showed at most.
  for (const [height, most] of [[58, 18], [50, 15], [45, 14], [40, 12], [36, 11], [30, 9], [26, 7], [24, 7], [20, 5], [16, 5]]) {
    const full = readComposer("opencode", result(opencodeRows(numbered(1, most), height - 1)));
    assert.equal(full.clipped, true, `height ${height}`);
  }
  assert.equal(readComposer("opencode", result(opencodeRows(numbered(1, 10), 57))).clipped, false);
});

test("a rewrite taller than the composer counts as inserted, not exact, and is pasted once", async () => {
  const prompt = numbered(1, 30).join("\n");
  const { deps, s } = setup();
  const read = deps.readScreen;
  deps.readScreen = async () => (s.pastes.length ? result(claudeLong) : read());
  const r = await replaceInBackground(deps, job({ prompt }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.exact, false);
  assert.equal(s.pastes.length, 1);
});

test("undo of a clipped rewrite clears its hidden rows too", async () => {
  const layout = numbered(1, 30).join("\n");
  const { deps, s } = setup({ clearAfter: 31 });
  const read = deps.readScreen;
  deps.readScreen = async () => (s.cleared ? read() : result(claudeLong));
  const seen = readComposer("claude", result(claudeLong)).text;
  const r = await replaceInBackground(deps, job({ draft: { text: seen, layout }, prompt: "original" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(clears(s)[0].length >= 31);
});

test("rowsOf counts wide characters as two columns", () => {
  const cjk = "漢".repeat(60);
  assert.equal(rowsOf(cjk, 80), 3);
  assert.equal(rowsOf("a".repeat(60), 80), 2);
  assert.equal(rowsOf("😀".repeat(40), 80), 2);
});

test("a failed insert into an empty composer says the text could not be inserted", async () => {
  const { deps } = setup({ draft: "", failSend: [1] });
  const r = await replaceInBackground(deps, job({ draft: { text: "", layout: "" } }));
  assert.equal(r.ok, false);
  assert.match(r.message, /could not be inserted/);
  assert.doesNotMatch(r.message, /original/);
});

test("a terminal that no longer runs the agent is left alone, before the first clear", async () => {
  const { deps, s } = setup();
  const r = await replaceInBackground({ ...deps, sameKind: () => false }, job());
  assert.deepEqual([r.ok, r.cleared, r.stale], [false, false, true]);
  assert.equal(s.sends.length, 0);
});

test("an original holding hidden characters is refused before anything is cleared", async () => {
  for (const hidden of ["\u{e0041}", "\u2028"]) {
    const { deps, s } = setup({ draft: `fix${hidden}it` });
    const r = await replaceInBackground(deps, job({ draft: { text: `fix${hidden}it` }, prompt: "plain" }));
    assert.deepEqual([r.ok, r.cleared], [false, false]);
    assert.match(r.message, /cannot be pasted safely/);
    assert.equal(s.sends.length, 0);
  }
});

// Reads and sends cost fake time: readMs per read, ten seconds per send.
function slow(opts, readMs = 4000) {
  const { deps, s } = setup(opts);
  const clock = { t: 0 };
  const readScreen = deps.readScreen;
  const send = deps.send;
  return {
    s, clock,
    deps: {
      ...deps, now: () => clock.t,
      readScreen: async (t) => ((clock.t += readMs), readScreen(t)),
      send: async (...a) => ((clock.t += 10000), send(...a)),
    },
  };
}

test("slow reads during the clear stop it at the deadline and send nothing more", async () => {
  const { deps, s, clock } = slow({ clearAfter: Infinity });
  const r = await replaceInBackground(deps, job());
  assert.equal(r.ok, false);
  assert.equal(s.sends.length, 1);
  assert.ok(clock.t > DEADLINE_MS && clock.t < APPLY_LIMIT_MS, `took ${clock.t}`);
});

test("slow reads after the paste stop the wait at the deadline", async () => {
  const { deps, s, clock } = slow({ ignorePaste: true });
  const r = await replaceInBackground(deps, job());
  assert.equal(r.ok, false);
  assert.match(r.message, /not seen/);
  assert.equal(s.sends.length, 2);
  assert.ok(clock.t > DEADLINE_MS && clock.t < APPLY_LIMIT_MS, `took ${clock.t}`);
});

test("past the deadline before the paste, only the original goes back, within the limit", async () => {
  const { deps, s, clock } = slow({});
  const read = deps.readScreen;
  deps.readScreen = async (t) => {
    const out = await read(t);
    if (s.readsAfterClear === 2) clock.t = DEADLINE_MS + 1;
    return out;
  };
  const r = await replaceInBackground(deps, job());
  assert.equal(r.ok, false);
  assert.equal(s.sends.length, 2);
  assert.deepEqual(s.pastes, ["fix it now"]);
  assert.ok(clock.t < APPLY_LIMIT_MS, `took ${clock.t}`);
});

test("a prompt with a pasted-text label expands instead of being accepted as a chip", async () => {
  const prompt = "[Pasted text #1 +2 lines]\nfix this";
  const { deps, s } = setup({ chips: true });
  const r = await replaceInBackground(deps, job({ prompt }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(s.pastes, [prompt, prompt]);
});

test("a prompt with a pasted-text label fails when the chip never expands", async () => {
  const prompt = "[Pasted text #1 +2 lines]\nfix this";
  const { deps, s } = setup({ chips: true, chipsStuck: true });
  const r = await replaceInBackground(deps, job({ prompt }));
  assert.equal(r.ok, false);
  assert.match(r.message, /stayed collapsed/);
  assert.deepEqual(s.pastes, [prompt, prompt]);
});

test("restore expands a collapsed original that holds a pasted-text label", async () => {
  const original = "[Pasted text #1 +2 lines] fix this";
  const { deps, s } = setup({ draft: original, chips: true, failSend: [2] });
  const r = await replaceInBackground(deps, job({ draft: { text: original, layout: original }, prompt: "REWRITE" }));
  assert.equal(r.ok, false);
  assert.match(r.message, /The original draft was put back\./);
  assert.deepEqual(s.pastes, [original, original]);
});

test("restore reports when an original with a pasted-text label stays collapsed", async () => {
  const original = "[Pasted text #1 +2 lines] fix this";
  const { deps } = setup({ draft: original, chips: true, chipsStuck: true, failSend: [2] });
  const r = await replaceInBackground(deps, job({ draft: { text: original, layout: original }, prompt: "REWRITE" }));
  assert.equal(r.ok, false);
  assert.match(r.message, /The original draft is collapsed, so its pasted text would be lost if you send it\./);
});

test("restore does not report collapsed when the composer cannot be read after restore paste", async () => {
  const original = "[Pasted text #1 +2 lines] fix this";
  const { deps, s } = setup({ draft: original, chips: true, chipsStuck: true, failSend: [2] });
  const readScreen = deps.readScreen;
  deps.readScreen = async () => {
    if (s.pastes.length >= 1) return null;
    return readScreen();
  };
  const r = await replaceInBackground(deps, job({ draft: { text: original, layout: original }, prompt: "REWRITE" }));
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.message, /collapsed/);
  assert.match(r.message, /The original draft was put back\./);
});
