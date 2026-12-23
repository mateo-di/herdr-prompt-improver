import { register } from "node:module";
register("./herdr-stub.mjs", import.meta.url);

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { stub, reset } from "./herdr-stub.mjs";

const { loadSettings, runRewrite, loadBackend, saveChoice, rewriteDraft } = await import("../mods/prompt-improver/rewrite.js");
const { CLAUDE_DEFAULT_MODEL, readComposer } = await import("../mods/prompt-improver/improver.js");

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const MOD = join(REPO, "mods/prompt-improver");

function makeTmp() {
  return mkdtempSync(join(tmpdir(), "rewrite-test-"));
}

function mkExec({ tmp, files = {}, pyReal = [], handlers = {} }) {
  return async (cmd, args, opts = {}) => {
    stub.calls.push({ fn: "exec-real", cmd, args, opts });
    if (cmd === "mktemp") {
      mkdirSync(tmp, { recursive: true });
      return { code: 0, stdout: tmp + "\n", stderr: "" };
    }
    if (cmd === "rm") {
      // record only; cleanup done by test
      return { code: 0, stdout: "", stderr: "" };
    }
    if (cmd === "id") return { code: 0, stdout: "1000\n", stderr: "" };
    if (cmd === "find") return { code: 0, stdout: "", stderr: "" };
    if (cmd === "mise") {
      if (handlers.mise) return handlers.mise(args, opts);
      return { code: 0, stdout: "/usr/bin/opencode\n", stderr: "" };
    }
    if (cmd === "curl") {
      if (handlers.curl) return handlers.curl(args, opts);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (cmd === "python3") {
      const script = args.find((a) => typeof a === "string" && a.endsWith(".py"));
      const allowed = pyReal.some((p) => script && script.endsWith(p));
      if (allowed) {
        const r = spawnSync("python3", args, { encoding: "utf8", timeout: 10000, cwd: opts.cwd, env: process.env });
        return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      }
      if (handlers.python3) return handlers.python3(args, opts);
      return { code: 1, stdout: "", stderr: "" };
    }
    if (cmd === "env") {
      if (handlers.env) return handlers.env(args, opts);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (handlers[cmd]) return handlers[cmd](args, opts);
    return { code: 1, stdout: "", stderr: `unexpected ${cmd}` };
  };
}

function setup({ appHomeValue, homeValue, files = {}, execImpl, hcImpl }) {
  reset({
    appHomeValue,
    homeValue,
    hcImpl,
    readTextFileImpl: async (path) => {
      if (Object.hasOwn(files, path)) return files[path];
      const e = new Error("ENOENT");
      e.code = "ENOENT";
      throw e;
    },
    execImpl,
  });
}

function callsTo(cmd) {
  return stub.calls.filter((c) => c.fn === "exec-real" && c.cmd === cmd).map((c) => c);
}

function envCalls() {
  return callsTo("env");
}

function rmCalls() {
  return callsTo("rm");
}

const MANIFEST = (model = "google-vertex/gemini-4-neon") => JSON.stringify({ settings: { model, timeout_ms: 120000, max_draft_chars: 8000, agents_md_chars: 4000, opencode: "opencode", vertex_project: "", vertex_location: "" } });

test("loadSettings: chosen model wins over mod.json; backend defaults apply", async () => {
  const dir = makeTmp();
  setup({
    appHomeValue: dir, homeValue: dir,
    files: { [`${MOD}/mod.json`]: MANIFEST("google-vertex/gemini-4-neon") },
    execImpl: async () => ({ code: 1, stdout: "", stderr: "" }),
  });
  const chosen = await loadSettings(MOD, { backend: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash" });
  assert.equal(chosen.model, "openrouter/deepseek/deepseek-v4.1-flash");

  const codex = await loadSettings(MOD, { backend: "codex", model: "" });
  assert.equal(codex.model, "");

  const claude = await loadSettings(MOD, { backend: "claude", model: "" });
  assert.equal(claude.model, CLAUDE_DEFAULT_MODEL);

  const opencode = await loadSettings(MOD, { backend: "opencode", model: "" });
  assert.equal(opencode.model, "google-vertex/gemini-4-neon");
  rmSync(dir, { recursive: true, force: true });
});

test("stored-key provider copied: runs opencode with db file; none uses :memory:", async () => {
  const dir = makeTmp();
  const tmp = join(dir, "prompt-improver.TstRun1234");
  const files = {
    [`${MOD}/mod.json`]: MANIFEST(),
    [`${dir}/.config/opencode/opencode.json`]: JSON.stringify({}),
  };
  let sawDb = null;
  setup({
    appHomeValue: dir, homeValue: dir, files,
    execImpl: mkExec({
      tmp, files,
      handlers: {
        python3: async (args) => {
          // fake login.py: print copied
          if (args.some((a) => String(a).endsWith("login.py"))) return { code: 0, stdout: "copied\n", stderr: "" };
          return { code: 1, stdout: "", stderr: "" };
        },
        env: async (args) => { sawDb = args.find((a) => String(a).startsWith("OPENCODE_DB=")); return { code: 0, stdout: '{"type":"text","part":{"text":"<rewritten_prompt>ok</rewritten_prompt>"}}\n', stderr: "" }; },
      },
    }),
  });
  const r = await runRewrite(MOD, { ...await loadSettings(MOD, { backend: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash" }) }, "msg", "opencode");
  assert.equal(r.error, undefined);
  assert.equal(sawDb, `OPENCODE_DB=${tmp}/run.db`);
  const opencodeRuns = envCalls().filter((c) => c.args.includes("run"));
  assert.equal(opencodeRuns.length, 1);
  assert.ok(rmCalls().some((c) => c.args.includes(tmp)));
  rmSync(dir, { recursive: true, force: true });
});

test("stored-key provider none: runs opencode with :memory: and adds hint only on failure", async () => {
  const dir = makeTmp();
  const tmp = join(dir, "prompt-improver.TstRun1234");
  const files = { [`${MOD}/mod.json`]: MANIFEST() };
  const dbs = [];
  setup({
    appHomeValue: dir, homeValue: dir, files,
    execImpl: mkExec({
      tmp, files,
      handlers: {
        python3: async (args) => {
          if (args.some((a) => String(a).endsWith("login.py"))) return { code: 0, stdout: "none\n", stderr: "" };
          return { code: 1, stdout: "", stderr: "" };
        },
        env: async (args) => { dbs.push(args.find((a) => String(a).startsWith("OPENCODE_DB="))); return { code: 1, stdout: "", stderr: "boom" }; },
      },
    }),
  });
  const r = await runRewrite(MOD, { ...await loadSettings(MOD, { backend: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash" }) }, "msg", "opencode");
  assert.equal(dbs[0], "OPENCODE_DB=:memory:");
  assert.match(r.error, /No opencode login was found for this provider; `opencode auth login` adds one\./);
  assert.ok(rmCalls().some((c) => c.args.includes(tmp)));
  rmSync(dir, { recursive: true, force: true });
});

test("stored-key provider copied failure has no none-login hint", async () => {
  const dir = makeTmp();
  const tmp = join(dir, "prompt-improver.TstRun1234");
  setup({
    appHomeValue: dir, homeValue: dir,
    files: { [`${MOD}/mod.json`]: MANIFEST() },
    execImpl: mkExec({
      tmp,
      handlers: {
        python3: async (args) => {
          if (args.some((a) => String(a).endsWith("login.py"))) return { code: 0, stdout: "copied\n", stderr: "" };
          return { code: 1, stdout: "", stderr: "" };
        },
        env: async () => ({ code: 1, stdout: "", stderr: "boom" }),
      },
    }),
  });
  const r = await runRewrite(MOD, { ...await loadSettings(MOD, { backend: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash" }) }, "msg", "opencode");
  assert.match(r.error, /opencode failed/);
  assert.doesNotMatch(r.error, /No opencode login was found/);
  rmSync(dir, { recursive: true, force: true });
});

test("oauth/unknown/failed login.py return error and never run opencode", async () => {
  for (const outcome of [
    { code: 0, stdout: "oauth\n", stderr: "" },
    { code: 0, stdout: "wat\n", stderr: "" },
    { code: 1, stdout: "", stderr: "x" },
    null,
  ]) {
    const dir = makeTmp();
    const tmp = join(dir, "prompt-improver.TstRun1234");
    setup({
      appHomeValue: dir, homeValue: dir,
      files: { [`${MOD}/mod.json`]: MANIFEST() },
      execImpl: mkExec({
        tmp,
        handlers: {
          python3: async (args) => {
            if (args.some((a) => String(a).endsWith("login.py"))) return outcome ?? { code: 1, stdout: "", stderr: "" };
            return { code: 1, stdout: "", stderr: "" };
          },
          env: async () => ({ code: 0, stdout: "should-not-run", stderr: "" }),
        },
      }),
    });
    const r = await runRewrite(MOD, { ...await loadSettings(MOD, { backend: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash" }) }, "msg", "opencode");
    assert.ok(r.error);
    assert.equal(envCalls().filter((c) => c.args.includes("run")).length, 0);
    assert.ok(rmCalls().some((c) => c.args.includes(tmp)));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Vertex and Ollama never call login.py; failed Ollama ping errors and never runs opencode", async () => {
  const dir = makeTmp();
  const tmp = join(dir, "prompt-improver.TstRun1234");
  let loginCalled = false;
  setup({
    appHomeValue: dir, homeValue: dir,
    files: {
      [`${MOD}/mod.json`]: MANIFEST("google-vertex/gemini-4-neon"),
      [`${dir}/.config/opencode/opencode.json`]: JSON.stringify({ provider: { "google-vertex": { options: { project: "p", location: "l" } }, ollama: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:11434/v1" }, models: { llama3: { name: "llama3" } } } } }),
    },
    execImpl: mkExec({
      tmp,
      handlers: {
        python3: async (args) => { if (args.some((a) => String(a).endsWith("login.py"))) { loginCalled = true; return { code: 0, stdout: "copied\n", stderr: "" }; } return { code: 1, stdout: "", stderr: "" }; },
        env: async () => ({ code: 0, stdout: "ok", stderr: "" }),
      },
    }),
  });
  const vr = await runRewrite(MOD, { ...await loadSettings(MOD, { backend: "opencode", model: "google-vertex/gemini-4-neon" }) }, "msg", "opencode");
  assert.equal(vr.error, undefined);
  assert.equal(loginCalled, false);

  // Ollama: failed ping
  loginCalled = false;
  stub.calls = [];
  setup({
    appHomeValue: dir, homeValue: dir,
    files: {
      [`${MOD}/mod.json`]: MANIFEST("google-vertex/gemini-4-neon"),
      [`${dir}/.config/opencode/opencode.json`]: JSON.stringify({ provider: { ollama: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:11434/v1" }, models: { llama3: { name: "llama3" } } } } }),
    },
    execImpl: mkExec({
      tmp,
      handlers: {
        python3: async (args) => { if (args.some((a) => String(a).endsWith("login.py"))) { loginCalled = true; return { code: 0, stdout: "copied\n", stderr: "" }; } return { code: 1, stdout: "", stderr: "" }; },
        curl: async () => ({ code: 7, stdout: "", stderr: "" }),
        env: async () => ({ code: 0, stdout: "ok", stderr: "" }),
      },
    }),
  });
  const or = await runRewrite(MOD, { ...await loadSettings(MOD, { backend: "opencode", model: "ollama/llama3" }) }, "msg", "opencode");
  assert.match(or.error, /Ollama is not answering/);
  assert.equal(loginCalled, false);
  assert.equal(envCalls().filter((c) => c.args.includes("run")).length, 0);

  // Ollama: answering
  stub.execImpl = mkExec({ tmp, handlers: { python3: async () => { loginCalled = true; return { code: 0, stdout: "copied\n", stderr: "" }; } } });
  const ok = await runRewrite(MOD, { ...await loadSettings(MOD, { backend: "opencode", model: "ollama/llama3" }) }, "msg", "opencode");
  assert.equal(ok.error, undefined);
  assert.equal(loginCalled, false);
  assert.equal(envCalls().filter((c) => c.args.includes("run")).length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test("claude and codex refused login status errors and run nothing else", async () => {
  for (const backend of ["claude", "codex"]) {
    const dir = makeTmp();
    const tmp = join(dir, "prompt-improver.TstRun1234");
    setup({
      appHomeValue: dir, homeValue: dir,
      files: { [`${MOD}/mod.json`]: MANIFEST(), [`${MOD}/rewriter/.xdg/opencode/agents/prompt-rewriter.md`]: "---\nname: x\n---\nBody" },
      execImpl: mkExec({
        tmp,
        handlers: {
          env: async (args) => {
            if (args.includes("auth") || args.includes("login")) return { code: 1, stdout: "", stderr: "" };
            return { code: 0, stdout: "should-not-run", stderr: "" };
          },
        },
      }),
    });
    const r = await runRewrite(MOD, { ...await loadSettings(MOD, { backend, model: "" }) }, "msg", backend);
    assert.match(r.error, new RegExp(`${backend} is not logged in`));
    const runs = envCalls().filter((c) => c.args.includes("-p") || c.args.includes("exec") || c.args.includes("run"));
    assert.equal(runs.length, 0);
    assert.ok(rmCalls().some((c) => c.args.includes(tmp)));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("private temp dir is removed after success, failed run, refused login and exec throw", async () => {
  const scenarios = [
    {
      name: "success",
      handler: { env: async (args) => {
        const isLogin = args.includes("login") && args.includes("status");
        if (isLogin) return { code: 0, stdout: "Logged in using ChatGPT\n", stderr: "" };
        return { code: 0, stdout: '{"type":"text","part":{"text":"ok"}}\n', stderr: "" };
      } },
      backend: "codex",
      expectError: false,
    },
    {
      name: "failed run",
      handler: { env: async (args) => {
        const isLogin = args.includes("login") && args.includes("status");
        if (isLogin) return { code: 0, stdout: "Logged in using ChatGPT\n", stderr: "" };
        return { code: 2, stdout: "", stderr: "bad" };
      } },
      backend: "codex",
      expectError: true,
    },
    {
      name: "refused login",
      handler: { env: async () => ({ code: 1, stdout: "", stderr: "" }) },
      backend: "codex",
      expectError: true,
    },
    {
      name: "throw",
      handler: { env: async () => { throw new Error("boom"); } },
      backend: "codex",
      expectError: true,
    },
  ];
  for (const s of scenarios) {
    const dir = makeTmp();
    const tmp = join(dir, "prompt-improver.TstRun1234");
    setup({
      appHomeValue: dir, homeValue: dir,
      files: { [`${MOD}/mod.json`]: MANIFEST(), [`${MOD}/rewriter/.xdg/opencode/agents/prompt-rewriter.md`]: "---\nname: x\n---\nBody" },
      execImpl: mkExec({ tmp, handlers: s.handler }),
    });
    const r = await runRewrite(MOD, { ...await loadSettings(MOD, { backend: s.backend, model: "" }) }, "msg", s.backend);
    if (s.expectError) assert.ok(r.error, s.name); else assert.equal(r.error, undefined, s.name);
    assert.ok(rmCalls().some((c) => c.args.includes(tmp)), s.name);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saveChoice then loadBackend/loadSettings preserves backend/model and keeps replace/history (real config.py)", async () => {
  const dir = makeTmp();
  const appHomeValue = join(dir, "app");
  mkdirSync(appHomeValue, { recursive: true });
  const configPath = join(appHomeValue, "prompt-improver.json");
  writeFileSync(configPath, JSON.stringify({ replace: "confirm", history: 12 }) + "\n");

  // Make real python3 config.py run through our stub.
  const files = {
    [`${MOD}/mod.json`]: MANIFEST("google-vertex/gemini-4-neon"),
  };
  setup({
    appHomeValue, homeValue: dir, files,
    execImpl: async (cmd, args, opts) => {
      stub.calls.push({ fn: "exec-real", cmd, args, opts });
      if (cmd === "python3") {
        const r = spawnSync("python3", args, { encoding: "utf8", timeout: 10000, cwd: opts.cwd, env: process.env });
        return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    },
  });

  for (const choice of [
    { backend: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash" },
    { backend: "claude", model: "claude-sonnet-5-5" },
    { backend: "codex", model: "" },
  ]) {
    await saveChoice(choice.backend, choice.model);
    // wire readTextFile to read the real file
    setup({
      appHomeValue, homeValue: dir,
      files: { [`${MOD}/mod.json`]: MANIFEST("google-vertex/gemini-4-neon"), [configPath]: readFileSync(configPath, "utf8") },
      execImpl: async (cmd, args, opts) => {
        stub.calls.push({ fn: "exec-real", cmd, args, opts });
        if (cmd === "python3") {
          const r = spawnSync("python3", args, { encoding: "utf8", timeout: 10000, cwd: opts.cwd, env: process.env });
          return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
        }
        return { code: 1, stdout: "", stderr: "" };
      },
    });
    const cfg = await loadBackend();
    const settings = await loadSettings(MOD, cfg);
    assert.equal(cfg.backend, choice.backend);
    assert.equal(cfg.model, choice.model);
    assert.equal(cfg.replace, "confirm");
    assert.equal(cfg.history, 12);
    if (choice.backend === "codex") assert.equal(settings.model, "");
    else if (choice.backend === "claude" && choice.model) assert.equal(settings.model, choice.model);
    else if (choice.backend === "opencode") assert.equal(settings.model, choice.model);
  }
  rmSync(dir, { recursive: true, force: true });
});

const screenJson = (...lines) => JSON.stringify({ complete: true, how: "screen", text: lines.join("\n") });
const claudeScreen = (...lines) => ({
  code: 0,
  stdout: screenJson("───────────────────", ...lines, "───────────────────",
    "  Opus 5.5 v2.1.308 /tmp/probe $0.00",
    "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 2 agents"),
});

test("rewriteDraft normalizes a wrapped Claude pasted-text label and keeps raw draft", async () => {
  const dir = makeTmp();
  const homeDir = join(dir, "home");
  const tmp = join(dir, "prompt-improver.TstRun1234");
  const screen = claudeScreen("❯ fix [Past", "  ed text #1 +6 lines] please");
  const files = {
    [`${MOD}/mod.json`]: MANIFEST(),
    [`${MOD}/rewriter/.xdg/opencode/agents/prompt-rewriter.md`]: "---\nname: x\n---\nBody",
  };
  let sentMessage = "";
  setup({
    appHomeValue: dir, homeValue: homeDir, files,
    execImpl: mkExec({
      tmp, files,
      handlers: {
        env: async (args) => {
          if (args.includes("run")) {
            sentMessage = args[args.length - 1];
            return { code: 0, stdout: '{"type":"text","part":{"text":"<rewritten_prompt>fix [Pasted text #1 +6 lines] please</rewritten_prompt>"}}\n', stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    }),
    hcImpl: async () => screen,
  });
  const raw = readComposer("claude", screen);
  const r = await rewriteDraft({ sleep: () => new Promise(() => {}) }, {
    terminal: "t1", kind: "claude", cwd: "", backend: "opencode",
    settings: { model: "google-vertex/gemini-4-neon", opencode: "opencode", timeout_ms: 120000, max_draft_chars: 8000, agents_md_chars: 4000, vertex_project: "p", vertex_location: "l" },
  });
  assert.equal(r.error, undefined);
  assert.equal(r.draft.text, raw.text);
  assert.match(r.laid, /\[Pasted text #1 \+6 lines\]/);
  assert.match(sentMessage, /<draft>fix \[Pasted text #1 \+6 lines\] please<\/draft>/);
  rmSync(dir, { recursive: true, force: true });
});

test("rewriteDraft warns first when the rewrite drops a pasted-text label", async () => {
  const dir = makeTmp();
  const homeDir = join(dir, "home");
  const tmp = join(dir, "prompt-improver.TstRun1234");
  const screen = claudeScreen("❯ fix [Pasted text #1 +6 lines] please");
  const files = {
    [`${MOD}/mod.json`]: MANIFEST(),
    [`${MOD}/rewriter/.xdg/opencode/agents/prompt-rewriter.md`]: "---\nname: x\n---\nBody",
  };
  setup({
    appHomeValue: dir, homeValue: homeDir, files,
    execImpl: mkExec({
      tmp, files,
      handlers: {
        env: async (args) => {
          if (args.includes("run")) {
            return { code: 0, stdout: '{"type":"text","part":{"text":"<rewritten_prompt>fix this please</rewritten_prompt>"}}\n', stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    }),
    hcImpl: async () => screen,
  });
  const r = await rewriteDraft({ sleep: () => new Promise(() => {}) }, {
    terminal: "t1", kind: "claude", cwd: "", backend: "opencode",
    settings: { model: "google-vertex/gemini-4-neon", opencode: "opencode", timeout_ms: 120000, max_draft_chars: 8000, agents_md_chars: 4000, vertex_project: "p", vertex_location: "l" },
  });
  assert.equal(r.error, undefined);
  assert.match(r.warnings[0], /^Pasted text missing from the rewrite:/);
  rmSync(dir, { recursive: true, force: true });
});

test("rewriteDraft refuses image chips before running the model", async () => {
  const dir = makeTmp();
  const homeDir = join(dir, "home");
  const screen = claudeScreen("❯ look [Image #1]");
  let modelRan = false;
  setup({
    appHomeValue: dir, homeValue: homeDir,
    files: { [`${MOD}/mod.json`]: MANIFEST() },
    execImpl: mkExec({
      tmp: join(dir, "tmp"),
      handlers: {
        env: async (args) => { if (args.includes("run")) modelRan = true; return { code: 0, stdout: "", stderr: "" }; },
      },
    }),
    hcImpl: async () => screen,
  });
  const r = await rewriteDraft({ sleep: () => new Promise(() => {}) }, {
    terminal: "t1", kind: "claude", cwd: "", backend: "opencode",
    settings: { model: "google-vertex/gemini-4-neon", opencode: "opencode", timeout_ms: 120000, max_draft_chars: 8000, agents_md_chars: 4000, vertex_project: "p", vertex_location: "l" },
  });
  assert.match(r.error, /image or another attachment/);
  assert.equal(modelRan, false);
  rmSync(dir, { recursive: true, force: true });
});

test("rewriteDraft normalizes pasted-text labels in the model answer", async () => {
  const dir = makeTmp();
  const homeDir = join(dir, "home");
  const tmp = join(dir, "prompt-improver.TstRun1234");
  const screen = claudeScreen("❯ fix [Pasted text #1 +6 lines] [Pasted text #2]");
  const files = {
    [`${MOD}/mod.json`]: MANIFEST(),
    [`${MOD}/rewriter/.xdg/opencode/agents/prompt-rewriter.md`]: "---\nname: x\n---\nBody",
  };
  setup({
    appHomeValue: dir, homeValue: homeDir, files,
    execImpl: mkExec({
      tmp, files,
      handlers: {
        env: async (args) => {
          if (args.includes("run")) {
            return { code: 0, stdout: JSON.stringify({ type: "text", part: { text: "<rewritten_prompt>fix [Pasted text #1\n+6 lines] [pasted text #2]</rewritten_prompt>" } }) + "\n", stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    }),
    hcImpl: async () => screen,
  });
  const r = await rewriteDraft({ sleep: () => new Promise(() => {}) }, {
    terminal: "t1", kind: "claude", cwd: "", backend: "opencode",
    settings: { model: "google-vertex/gemini-4-neon", opencode: "opencode", timeout_ms: 120000, max_draft_chars: 8000, agents_md_chars: 4000, vertex_project: "p", vertex_location: "l" },
  });
  assert.equal(r.error, undefined);
  assert.equal(r.parsed.prompt, "fix [Pasted text #1 +6 lines] [Pasted text #2]");
  assert.deepEqual(r.warnings, []);
  rmSync(dir, { recursive: true, force: true });
});

test("rewriteDraft refuses a model answer that is only pasted text", async () => {
  const dir = makeTmp();
  const homeDir = join(dir, "home");
  const tmp = join(dir, "prompt-improver.TstRun1234");
  const screen = claudeScreen("❯ fix [Pasted text #1 +6 lines] please");
  const files = {
    [`${MOD}/mod.json`]: MANIFEST(),
    [`${MOD}/rewriter/.xdg/opencode/agents/prompt-rewriter.md`]: "---\nname: x\n---\nBody",
  };
  setup({
    appHomeValue: dir, homeValue: homeDir, files,
    execImpl: mkExec({
      tmp, files,
      handlers: {
        env: async (args) => {
          if (args.includes("run")) {
            return { code: 0, stdout: '{"type":"text","part":{"text":"<rewritten_prompt>[Pasted text #1 +6 lines]</rewritten_prompt>"}}\n', stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    }),
    hcImpl: async () => screen,
  });
  const r = await rewriteDraft({ sleep: () => new Promise(() => {}) }, {
    terminal: "t1", kind: "claude", cwd: "", backend: "opencode",
    settings: { model: "google-vertex/gemini-4-neon", opencode: "opencode", timeout_ms: 120000, max_draft_chars: 8000, agents_md_chars: 4000, vertex_project: "p", vertex_location: "l" },
  });
  assert.equal(r.error, "The model's answer could not be used: it is only pasted text.");
  rmSync(dir, { recursive: true, force: true });
});

test("rewriteDraft refuses a model answer that invents an attachment label", async () => {
  const dir = makeTmp();
  const homeDir = join(dir, "home");
  const tmp = join(dir, "prompt-improver.TstRun1234");
  const screen = claudeScreen("❯ fix [Pasted text #1 +6 lines] please");
  const files = {
    [`${MOD}/mod.json`]: MANIFEST(),
    [`${MOD}/rewriter/.xdg/opencode/agents/prompt-rewriter.md`]: "---\nname: x\n---\nBody",
  };
  setup({
    appHomeValue: dir, homeValue: homeDir, files,
    execImpl: mkExec({
      tmp, files,
      handlers: {
        env: async (args) => {
          if (args.includes("run")) {
            return { code: 0, stdout: JSON.stringify({ type: "text", part: { text: "<rewritten_prompt>fix [Pasted text #1 +6 lines] [Image #1]</rewritten_prompt>" } }) + "\n", stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    }),
    hcImpl: async () => screen,
  });
  const r = await rewriteDraft({ sleep: () => new Promise(() => {}) }, {
    terminal: "t1", kind: "claude", cwd: "", backend: "opencode",
    settings: { model: "google-vertex/gemini-4-neon", opencode: "opencode", timeout_ms: 120000, max_draft_chars: 8000, agents_md_chars: 4000, vertex_project: "p", vertex_location: "l" },
  });
  assert.equal(r.error, "The model's answer could not be used: it holds an attachment label.");
  rmSync(dir, { recursive: true, force: true });
});

test("rewriteDraft ignores label-like model text when the draft had no pasted-text label", async () => {
  const dir = makeTmp();
  const homeDir = join(dir, "home");
  const tmp = join(dir, "prompt-improver.TstRun1234");
  const screen = claudeScreen("❯ fix this please");
  const files = {
    [`${MOD}/mod.json`]: MANIFEST(),
    [`${MOD}/rewriter/.xdg/opencode/agents/prompt-rewriter.md`]: "---\nname: x\n---\nBody",
  };
  setup({
    appHomeValue: dir, homeValue: homeDir, files,
    execImpl: mkExec({
      tmp, files,
      handlers: {
        env: async (args) => {
          if (args.includes("run")) {
            return { code: 0, stdout: JSON.stringify({ type: "text", part: { text: "<rewritten_prompt>fix [Pasted text #1] please</rewritten_prompt>" } }) + "\n", stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    }),
    hcImpl: async () => screen,
  });
  const r = await rewriteDraft({ sleep: () => new Promise(() => {}) }, {
    terminal: "t1", kind: "claude", cwd: "", backend: "opencode",
    settings: { model: "google-vertex/gemini-4-neon", opencode: "opencode", timeout_ms: 120000, max_draft_chars: 8000, agents_md_chars: 4000, vertex_project: "p", vertex_location: "l" },
  });
  assert.equal(r.error, undefined);
  assert.equal(r.parsed.prompt, "fix [Pasted text #1] please");
  rmSync(dir, { recursive: true, force: true });
});

test("rewriteDraft refuses when redaction swallows a pasted-text label", async () => {
  const dir = makeTmp();
  const homeDir = join(dir, "home");
  const screen = claudeScreen("❯ password: [Pasted text #1 +6 lines]");
  let modelRan = false;
  setup({
    appHomeValue: dir, homeValue: homeDir,
    files: { [`${MOD}/mod.json`]: MANIFEST() },
    execImpl: mkExec({
      tmp: join(dir, "tmp"),
      handlers: {
        env: async (args) => { if (args.includes("run")) modelRan = true; return { code: 0, stdout: "", stderr: "" }; },
      },
    }),
    hcImpl: async () => screen,
  });
  const r = await rewriteDraft({ sleep: () => new Promise(() => {}) }, {
    terminal: "t1", kind: "claude", cwd: "", backend: "opencode",
    settings: { model: "google-vertex/gemini-4-neon", opencode: "opencode", timeout_ms: 120000, max_draft_chars: 8000, agents_md_chars: 4000, vertex_project: "p", vertex_location: "l" },
  });
  assert.equal(r.error, "A pasted text label looks like a secret where it stands; put a word before it and try again. Nothing was sent.");
  assert.equal(modelRan, false);
  rmSync(dir, { recursive: true, force: true });
});
