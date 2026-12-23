import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  agentKind,
  extractDraft,
  createRedactor,
  buildMessage,
  sanitize,
  parseRewrite,
  parseOpencode,
  missingLiterals,
  missingPlaceholders,
  clearKeys,
  opencodeCommand,
  opencodeEnv,
  readComposer,
  findSecrets,
  wrapsSecret,
  prepareMessage,
  readAgentsMd,
  unknownPlaceholders,
  rewriteWarnings,
  tempDirArgs,
  isPrivateTempDir,
  removableTempDir,
  staleTempDirsCommand,
  pasteChips,
  stripOneNewline,
  resolveOpencodeBin,
  stderrNote,
  validOpencodeSetting,
  vertexFromOpencodeConfig,
  rewriteInstructions,
  codexCommand,
  parseCodex,
  codexLoginStatusCommand,
  codexLoginStatusOk,
  parseMachineConfig,
  modelLabel,
  MODEL_CHOICES,
  CLAUDE_DEFAULT_MODEL,
  layoutDraft,
  pasteChunks,
  clearChunks,
  hasControlBytes,
  isAllowedChunk,
  CLEAR_FRAME,
  claudeCommand,
  claudeLoginStatusCommand,
  claudeLoginStatusOk,
  parseClaude,
  ollamaConfig,
  normalizePastedText,
  pastedTextLabels,
  pasteLabelProblem,
} from "../mods/prompt-improver/improver.js";

// ---------------------------------------------------------------------------
// Fixtures (shapes reused from the reference tests)
// ---------------------------------------------------------------------------

const screen = (...lines) => ({
  code: 0,
  stdout: JSON.stringify({ complete: true, how: "screen", text: lines.join("\n") }),
});

const codex = (...lines) => screen(...lines,
  "  GPT-6.2-Sol medium · /tmp/probe",
  "             ⚠ 3 warnings · f2 to view",
);

const claude = (...lines) => screen("───────────────────", ...lines, "───────────────────",
  "  Opus 5.5 v2.1.308 /tmp/probe $0.00",
  "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 2 agents",
);

// ---------------------------------------------------------------------------
// Constants for redaction patterns
// ---------------------------------------------------------------------------

const AWS_KEY = "AKIA" + "0123456789ABCDEF"; // AKIA + 16 uppercase alphanumerics
const GH_KEY = "ghp_" + "a".repeat(36);
// Fake values are split so secret scanners do not flag the fixtures.
const SLACK_TOKEN = "xoxb-" + "1234567890-abcdefghij";
const GOOGLE_KEY = "AIza" + "A".repeat(35);
const OAUTH_TOKEN = "ya29." + "b".repeat(30);
const SK_KEY = "sk-" + "c".repeat(20);
const SKANT_KEY = "sk-ant-" + "d".repeat(20);
const JWT = "eyJ" + "e".repeat(5) + "." + "f".repeat(8) + "." + "g".repeat(8);
const BEARER_TOKEN = "h".repeat(20);
const URL_PASSWORD = "postgres://user:secret123@host";
const ASSIGNMENT_VALUE = "hunter2secret";

const pick = (d) => d && { text: d.text, lines: d.lines };

// ---------------------------------------------------------------------------
// agentKind
// ---------------------------------------------------------------------------

test("agentKind maps claude/claude-code to claude, codex to codex, and opencode to opencode", () => {
  assert.equal(agentKind("claude"), "claude");
  assert.equal(agentKind("claude-code"), "claude");
  assert.equal(agentKind("codex"), "codex");
  assert.equal(agentKind("opencode"), "opencode");
  assert.equal(agentKind("cursor"), null);
  assert.equal(agentKind(undefined), null);
});

// ---------------------------------------------------------------------------
// extractDraft
// ---------------------------------------------------------------------------

test("extractDraft returns text and lines for a Claude single-line draft", () => {
  const draft = extractDraft("claude", claude("❯ glass draft"));
  assert.deepEqual(pick(draft), { text: "glass draft", lines: 1 });
});

test("extractDraft returns text and lines for a Claude multi-line draft", () => {
  const draft = extractDraft("claude", claude("❯ glass draft", "  another line"));
  assert.deepEqual(pick(draft), { text: "glass draft another line", lines: 2 });
});

test("extractDraft accepts the claude-code alias", () => {
  const draft = extractDraft("claude-code", claude("❯ glass draft"));
  assert.deepEqual(pick(draft), { text: "glass draft", lines: 1 });
});

test("extractDraft rejects empty and Try placeholder composers", () => {
  assert.equal(extractDraft("claude", claude("❯ ")), null);
  assert.equal(extractDraft("claude", claude('❯ Try "fix lint errors"')), null);
});

test("extractDraft reads a Claude draft when the mode row has no key hint", () => {
  const withMode = (row, mode) => screen("───────────────────", row, "───────────────────",
    "  Haiku 5.5 v2.1.356 /tmp/probe $0.02", mode);
  for (const mode of ["  ⏵⏵ accept edits on · 1 shell", "  ⏵⏵ auto mode on · 1 shell", "  ⏸ manual mode on · 1 shell",
    "  ⏵⏵ don't ask on"]) {
    assert.deepEqual(pick(extractDraft("claude", withMode("❯ fix it", mode))), { text: "fix it", lines: 1 }, mode);
    assert.equal(readComposer("claude", withMode("❯ ", mode)).empty, true, mode);
  }
  for (const other of ["  auto mode on · 1 shell", "  ⏵⏵ turn it on please", "  ⏵⏵ auto mode on please"]) {
    assert.equal(extractDraft("claude", withMode("❯ fix it", other)), null, other);
  }
});

test("extractDraft supports a named-rule Claude composer", () => {
  const named = screen("───── Panel ─", "❯ glass draft", "  another line", "───────────────────",
    "  Opus 5.5 v2.1.308 /tmp/probe $0.00",
    "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 2 agents",
  );
  const draft = extractDraft("claude", named);
  assert.deepEqual(pick(draft), { text: "glass draft another line", lines: 2 });
});

test("extractDraft returns a Codex draft", () => {
  const draft = extractDraft("codex", codex("› glass draft", "  another line"));
  assert.deepEqual(pick(draft), { text: "glass draft another line", lines: 2 });
});

test("extractDraft rejects Codex placeholder drafts", () => {
  assert.equal(extractDraft("codex", codex("› Ask Codex to do anything")), null);
});

test("extractDraft rejects invalid results", () => {
  assert.equal(extractDraft("claude", { code: 1, stdout: "{}" }), null);
  assert.equal(extractDraft("claude", { code: 0, stdout: "not json" }), null);
  assert.equal(extractDraft("claude", { code: 0, stdout: JSON.stringify({ complete: false, how: "screen", text: "" }) }), null);
  assert.equal(extractDraft("claude", { code: 0, stdout: JSON.stringify({ complete: true, how: "json", text: "" }) }), null);
  assert.equal(extractDraft("claude", { code: 0, stdout: JSON.stringify({ complete: true, how: "screen", text: 5 }) }), null);
  assert.equal(extractDraft("unknown", claude("❯ glass draft")), null);
});

// ---------------------------------------------------------------------------
// createRedactor: pattern table
// ---------------------------------------------------------------------------

const redactCases = [
  ["pem", "-----BEGIN RSA " + "PRIVATE KEY-----\nMIIE\n-----END RSA " + "PRIVATE KEY-----", "[[SECRET_1]]"],
  ["aws", "key=" + AWS_KEY, "key=[[SECRET_1]]"],
  ["github-ghp", "token " + GH_KEY, "token [[SECRET_1]]"],
  ["github-gho", "token " + "gho_" + "a".repeat(36), "token [[SECRET_1]]"],
  ["github-ghu", "token " + "ghu_" + "a".repeat(36), "token [[SECRET_1]]"],
  ["github-ghs", "token " + "ghs_" + "a".repeat(36), "token [[SECRET_1]]"],
  ["github-ghr", "token " + "ghr_" + "a".repeat(36), "token [[SECRET_1]]"],
  ["github-pat", "token " + "github_pat_" + "a".repeat(20), "token [[SECRET_1]]"],
  ["slack", "chat " + SLACK_TOKEN, "chat [[SECRET_1]]"],
  ["google", "key " + GOOGLE_KEY, "key [[SECRET_1]]"],
  ["oauth", "token " + OAUTH_TOKEN, "token [[SECRET_1]]"],
  ["sk", "key " + SK_KEY, "key [[SECRET_1]]"],
  ["sk-ant", "key " + SKANT_KEY, "key [[SECRET_1]]"],
  ["jwt", "token " + JWT, "token [[SECRET_1]]"],
  ["bearer", "Authorization: Bearer " + BEARER_TOKEN, "Authorization: Bearer [[SECRET_1]]"],
  ["url-password", URL_PASSWORD, "postgres://user:[[SECRET_1]]@host"],
  ["url-password-same", "redis://admin:admin@db", "redis://admin:[[SECRET_1]]@db"],
  ["url-mysql", "mysql://user:secret123@host", "mysql://user:[[SECRET_1]]@host"],
  ["assignment", "password: " + ASSIGNMENT_VALUE, "password: [[SECRET_1]]"],
  ["assignment-api-key", "api_key = 'abcdef123'", "api_key = '[[SECRET_1]]'"],
  ["assignment-secret", "secret=hunter2secret", "secret=[[SECRET_1]]"],
  ["assignment-case", "Password: " + ASSIGNMENT_VALUE, "Password: [[SECRET_1]]"],
];

for (const [name, input, expected] of redactCases) {
  test(`redactor redacts the ${name} pattern`, () => {
    const redactor = createRedactor();
    assert.equal(redactor.redact(input), expected);
  });
}

const redactNegatives = [
  ["pem", "-----BEGIN PUBLIC KEY-----"],
  ["aws", "AKIA123"],
  ["github", "ghp_short"],
  ["slack", "xox"],
  ["google", "AIza" + "A".repeat(10)],
  ["oauth", "ya29"],
  ["sk", "sk-short"],
  ["sk-ant", "sk-ant-short"],
  ["jwt", "eyJabc.def"],
  ["bearer", "Bearer short"],
  ["url-password", "postgres://user@host"],
  ["assignment", "password: abc"],
  ["prose", "token bucket password reset flow the secret sauce api key rotation docs"],
];

for (const [name, input] of redactNegatives) {
  test(`redactor leaves the ${name} near-miss untouched`, () => {
    const redactor = createRedactor();
    assert.equal(redactor.redact(input), input);
  });
}

test("the same secret value maps to the same placeholder across redact calls", () => {
  const redactor = createRedactor();
  const first = redactor.redact("key " + AWS_KEY);
  assert.equal(first, "key [[SECRET_1]]");
  const second = redactor.redact("key " + AWS_KEY);
  assert.equal(second, "key [[SECRET_1]]");
  assert.equal(redactor.count(), 1);
  assert.deepEqual(redactor.placeholders(), ["[[SECRET_1]]"]);
});

test("restore puts the original secret values back", () => {
  const redactor = createRedactor();
  const original = "key " + AWS_KEY + " password: " + ASSIGNMENT_VALUE;
  const redacted = redactor.redact(original);
  assert.equal(redacted, "key [[SECRET_1]] password: [[SECRET_2]]");
  assert.equal(redactor.restore(redacted), original);
});

test("redactor count and placeholders reflect redacted secrets", () => {
  const redactor = createRedactor();
  redactor.redact("a " + AWS_KEY);
  redactor.redact("b " + GH_KEY);
  assert.equal(redactor.count(), 2);
  assert.deepEqual(redactor.placeholders(), ["[[SECRET_1]]", "[[SECRET_2]]"]);
});

// ---------------------------------------------------------------------------
// buildMessage
// ---------------------------------------------------------------------------

test("buildMessage cuts the excerpt and embeds repo and draft", () => {
  const msg = buildMessage({ repo: "carto", agentsMd: "x".repeat(50), draft: "do it" }, { agentsMdChars: 10 });
  assert.ok(msg.startsWith("<repo>carto</repo>\n"));
  assert.ok(msg.includes("<agents_md>xxxxxxxxxx</agents_md>"));
  assert.ok(msg.endsWith("<draft>do it</draft>"));
  assert.ok(msg.endsWith("</agents_md>\n<draft>do it</draft>"));
});

test("buildMessage uses an empty excerpt when agentsMd is absent", () => {
  const msg = buildMessage({ repo: "r", draft: "d" });
  assert.ok(msg.includes("<agents_md></agents_md>"));
  assert.ok(msg.endsWith("<draft>d</draft>"));
});

test("buildMessage throws when the draft is too long", () => {
  assert.throws(
    () => buildMessage({ repo: "r", draft: "x".repeat(8001) }),
    (err) => err instanceof Error && err.message.startsWith("draft too long"),
  );
  assert.throws(
    () => buildMessage({ repo: "r", draft: "x".repeat(5) }, { maxDraftChars: 4 }),
    (err) => err instanceof Error && err.message.startsWith("draft too long"),
  );
  // the draft is never truncated
  const msg = buildMessage({ repo: "r", draft: "x".repeat(10) }, { maxDraftChars: 20 });
  assert.ok(msg.endsWith("<draft>" + "x".repeat(10) + "</draft>"));
});

// ---------------------------------------------------------------------------
// sanitize
// ---------------------------------------------------------------------------

test("sanitize removes ANSI escapes and control characters", () => {
  assert.equal(sanitize("a\x1b[31mb\x1b[0m"), "ab");
  assert.equal(sanitize("\x1b[1;2Hok"), "ok");
  assert.equal(sanitize("\x1b]0;title\x07x"), "x");
  assert.equal(sanitize("a\x00b"), "ab");
  assert.equal(sanitize("p\r\nq"), "p\nq");
  assert.equal(sanitize("p\rs"), "p\ns");
  assert.equal(sanitize("a\tb"), "a\tb");
  assert.equal(sanitize("a\u202eb\u200bc\ufeff"), "abc");
});

// ---------------------------------------------------------------------------
// parseRewrite
// ---------------------------------------------------------------------------

test("parseRewrite extracts the prompt and changes, ignoring prose", () => {
  const raw = "Here you go:\n<rewritten_prompt>Fix the lint errors</rewritten_prompt>\n<changes>Removed dead code</changes>\nDone.";
  assert.deepEqual(parseRewrite(raw, 10), { prompt: "Fix the lint errors", changes: "Removed dead code" });
});

test("parseRewrite handles output without a changes tag", () => {
  const raw = "```\n<rewritten_prompt>hi</rewritten_prompt>\n```";
  assert.deepEqual(parseRewrite(raw, 10), { prompt: "hi", changes: "" });
});

test("parseRewrite throws when the prompt tag is missing", () => {
  assert.throws(
    () => parseRewrite("no tags here", 10),
    (err) => err instanceof Error && err.message.startsWith("malformed"),
  );
});

test("parseRewrite throws when the prompt tag is empty", () => {
  assert.throws(
    () => parseRewrite("<rewritten_prompt></rewritten_prompt>", 10),
    (err) => err instanceof Error && err.message.startsWith("malformed"),
  );
});

test("parseRewrite throws when the prompt is too long", () => {
  const long = "x".repeat(4001);
  assert.throws(
    () => parseRewrite("<rewritten_prompt>" + long + "</rewritten_prompt>", 1),
    (err) => err instanceof Error && err.message.startsWith("too long"),
  );
  const max = "x".repeat(4000);
  assert.deepEqual(parseRewrite("<rewritten_prompt>" + max + "</rewritten_prompt>", 1), { prompt: max, changes: "" });
});

// ---------------------------------------------------------------------------
// parseOpencode
// ---------------------------------------------------------------------------

test("parseOpencode returns the last text event part", () => {
  const stdout = '{"type":"text","part":{"text":"first"}}\nnot json\n{"type":"text","part":{"text":"second"}}\n{"type":"step"}\n';
  assert.equal(parseOpencode(stdout), "second");
  assert.equal(parseOpencode('{"type":"text","part":{"text":"only"}}\n'), "only");
  assert.equal(parseOpencode("garbage"), "");
});

// ---------------------------------------------------------------------------
// missingLiterals
// ---------------------------------------------------------------------------

test("missingLiterals reports draft literals missing from the output", () => {
  const draft = "src/index.js --verbose ECONNREFUSED 127.0.0.1:5432 https://example.com/a `npm test`";
  assert.deepEqual(missingLiterals(draft, ""), [
    "src/index.js",
    "--verbose",
    "ECONNREFUSED",
    "127.0.0.1:5432",
    "https://example.com/a",
    "npm test",
  ]);
});

test("missingLiterals omits literals present in the output", () => {
  const draft = "src/index.js --verbose";
  assert.deepEqual(missingLiterals(draft, "src/index.js --verbose"), []);
  assert.deepEqual(missingLiterals(draft, "nothing here"), ["src/index.js", "--verbose"]);
});

test("missingLiterals ignores sentence punctuation around tokens", () => {
  const draft = "mirá values-prod.yaml, y src/app.ts.";
  assert.deepEqual(missingLiterals(draft, "Check values-prod.yaml and src/app.ts"), []);
  assert.deepEqual(missingLiterals(draft, "nothing"), ["values-prod.yaml", "src/app.ts"]);
});

// ---------------------------------------------------------------------------
// missingPlaceholders
// ---------------------------------------------------------------------------

test("missingPlaceholders reports secret placeholders missing from the output", () => {
  const input = "use [[SECRET_1]] and [[SECRET_2]]";
  assert.deepEqual(missingPlaceholders(input, "use [[SECRET_1]] here"), ["[[SECRET_2]]"]);
  assert.deepEqual(missingPlaceholders(input, "no secrets"), ["[[SECRET_1]]", "[[SECRET_2]]"]);
});

// ---------------------------------------------------------------------------
// clearKeys
// ---------------------------------------------------------------------------

test("clearKeys returns ctrl-e, ctrl-u, backspace, delete repeated rows+1 times", () => {
  assert.deepEqual(clearKeys("claude", 1), ["ctrl-e", "ctrl-u", "backspace", "delete", "ctrl-e", "ctrl-u", "backspace", "delete"]);
  assert.deepEqual(clearKeys("codex", 0), ["ctrl-e", "ctrl-u", "backspace", "delete"]);
  for (const keys of [clearKeys("claude", 0), clearKeys("codex", 2)]) {
    for (const key of keys) {
      assert.ok(!["enter", "escape", "ctrl-c", "ctrl-d", "up", "down"].includes(key));
    }
  }
});

test("clearKeys throws for an unknown kind", () => {
  assert.throws(
    () => clearKeys("cursor", 1),
    (err) => err instanceof Error && err.message.startsWith("unknown"),
  );
});

// ---------------------------------------------------------------------------
// opencodeCommand
// ---------------------------------------------------------------------------

test("opencodeCommand builds the isolation env and the opencode argv", () => {
  const result = opencodeCommand({ rewriterDir: "/tmp/re", dataDir: "/tmp/d", model: "gpt-5", message: "hi" });
  assert.equal(result.command, "env");
  assert.deepEqual(result.args, [
    "-u", "OPENCODE_CONFIG",
    "-u", "OPENCODE_CONFIG_DIR",
    "-u", "OPENCODE_CONFIG_CONTENT",
    "-u", "OPENCODE_CLI_CONFIG_CONTENT",
    "XDG_CONFIG_HOME=/tmp/re/.xdg",
    "XDG_DATA_HOME=/tmp/d",
    "OPENCODE_DB=:memory:",
    "OPENCODE_DISABLE_CLAUDE_CODE=1",
    "OPENCODE_DISABLE_PROJECT_CONFIG=1",
    "OPENCODE_CONFIG_PROJECT_DISABLE=1",
    "opencode",
    "run",
    "--standalone",
    "--agent", "prompt-rewriter",
    "--title", "prompt-improver",
    "-m", "gpt-5",
    "--format", "json",
    "hi",
  ]);
});

test("opencodeCommand adds valid non-empty env entries after the isolation env", () => {
  const { args } = opencodeCommand({
    rewriterDir: "/tmp/re", dataDir: "/tmp/d", model: "m", message: "hi",
    env: { GOOGLE_CLOUD_PROJECT: "p", GOOGLE_VERTEX_LOCATION: " global ", EMPTY: "", "bad name": "x" },
  });
  const i = args.indexOf("OPENCODE_CONFIG_PROJECT_DISABLE=1");
  assert.deepEqual(args.slice(i + 1, args.indexOf("opencode")), [
    "GOOGLE_CLOUD_PROJECT=p",
    "GOOGLE_VERTEX_LOCATION=global",
  ]);
  assert.ok(!args.some((a) => a.startsWith("EMPTY=") || a.startsWith("bad name")));
});

test("opencodeCommand without env gives the plain argv", () => {
  const a = opencodeCommand({ rewriterDir: "/tmp/re", dataDir: "/tmp/d", model: "m", message: "hi" });
  const b = opencodeCommand({ rewriterDir: "/tmp/re", dataDir: "/tmp/d", model: "m", message: "hi", env: {} });
  assert.deepEqual(a, b);
  assert.equal(a.args[a.args.indexOf("OPENCODE_CONFIG_PROJECT_DISABLE=1") + 1], "opencode");
});

// ---------------------------------------------------------------------------
// Round 2: redaction formats, placeholders, bounds, composer reading
// ---------------------------------------------------------------------------

const V = "hunter2" + "secret"; // fake value, split from the keyword so scanners skip it

const moreRedactions = [
  ["env-prefix", "DB_PASSWORD=" + V, "DB_PASSWORD=[[SECRET_1]]"],
  ["export-token", "export GITHUB_TOKEN=" + V, "export GITHUB_TOKEN=[[SECRET_1]]"],
  ["aws-secret", "AWS_SECRET_ACCESS_KEY=" + V, "AWS_SECRET_ACCESS_KEY=[[SECRET_1]]"],
  ["azure-secret", "AZURE_CLIENT_SECRET=" + V, "AZURE_CLIENT_SECRET=[[SECRET_1]]"],
  ["camel-colon", "clientSecret: " + V, "clientSecret: [[SECRET_1]]"],
  ["api-secret", "api_secret=" + V, "api_secret=[[SECRET_1]]"],
  ["json-key", '{"password":"' + V + '"}', '{"password":"[[SECRET_1]]"}'],
  ["quoted-spaces", "password = 'two words here'", "password = '[[SECRET_1]]'"],
  ["pwd", "pwd=" + V, "pwd=[[SECRET_1]]"],
  ["credential", "credential: " + V, "credential: [[SECRET_1]]"],
  ["auth-basic", "Authorization: Basic dXNlcjpwYXNz", "Authorization: Basic [[SECRET_1]]"],
  ["auth-token", "Authorization: token abcd1234", "Authorization: token [[SECRET_1]]"],
  ["account-key", "AccountKey=" + "abc123/+==" + ";EndpointSuffix=x", "AccountKey=[[SECRET_1]];EndpointSuffix=x"],
  ["sas", "https://x.blob/y?sv=1&sig=" + "abcd%2Bef" + "&se=2", "https://x.blob/y?sv=1&sig=[[SECRET_1]]&se=2"],
  ["stripe-live", "key " + "sk_" + "live_" + "a".repeat(12), "key [[SECRET_1]]"],
  ["stripe-restricted", "key " + "rk_" + "test_" + "a".repeat(12), "key [[SECRET_1]]"],
  ["npm", "token " + "npm_" + "a".repeat(30), "token [[SECRET_1]]"],
  ["flag-password", "run --password " + V + " now", "run --password [[SECRET_1]] now"],
  ["flag-token-equals", "run --token=" + V, "run --token=[[SECRET_1]]"],
];

for (const [name, input, expected] of moreRedactions) {
  test(`redactor redacts the ${name} format`, () => {
    assert.equal(createRedactor().redact(input), expected);
  });
}

test("redactor leaves prose around keywords untouched", () => {
  for (const input of ["author: Mateo", "the token bucket", "--password-file ./x", "pwd is the current dir", "--token --verbose"]) {
    assert.equal(createRedactor().redact(input), input, input);
  }
});

test("an unterminated private key is redacted to the end of the text", () => {
  const text = "before -----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADANBg\nmore body";
  assert.equal(createRedactor().redact(text), "before [[SECRET_1]]");
});

test("overlapping matches merge into one span", () => {
  const pem = "-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIB\n-----END " + "PRIVATE KEY-----";
  const redactor = createRedactor();
  assert.equal(redactor.redact("secret=" + pem + " tail"), "secret=[[SECRET_1]] tail");
  assert.equal(redactor.restore("secret=[[SECRET_1]]"), "secret=" + pem);
  const spans = findSecrets("secret=" + pem);
  assert.equal(spans.length, 1);
  assert.equal(spans[0].secret, pem);
});

test("restore with a scope only restores placeholders found in the scope", () => {
  const redactor = createRedactor();
  const draft = redactor.redact("pw " + AWS_KEY);
  redactor.redact("other " + GH_KEY);
  assert.equal(redactor.restore("[[SECRET_1]] [[SECRET_2]]", draft), AWS_KEY + " [[SECRET_2]]");
  assert.deepEqual(unknownPlaceholders(draft, "[[SECRET_1]] [[SECRET_2]]"), ["[[SECRET_2]]"]);
  assert.deepEqual(unknownPlaceholders(draft, "[[SECRET_1]]"), []);
});

test("prepareMessage refuses a draft that already holds a placeholder", () => {
  assert.throws(() => prepareMessage(createRedactor(), { repo: "r", draft: "use [[SECRET_1]]" }), /placeholder/);
});

test("prepareMessage neutralizes placeholders in AGENTS.md and cannot restore them", () => {
  const redactor = createRedactor();
  const { message, redactedAgents } = prepareMessage(redactor, {
    repo: "r", agentsMd: "see [[SECRET_9]] and key " + AWS_KEY, draft: "hi",
  });
  assert.ok(!redactedAgents.includes("[[SECRET_9]]"));
  assert.ok(!message.includes(AWS_KEY));
  assert.deepEqual(unknownPlaceholders("hi", redactedAgents), ["[[SECRET_1]]"]);
});

test("prepareMessage bounds AGENTS.md before and after redaction", () => {
  const redactor = createRedactor();
  const far = "x".repeat(600) + " key " + AWS_KEY;
  const { redactedAgents } = prepareMessage(redactor, { repo: "r", agentsMd: far, draft: "hi" }, { agentsMdChars: 10 });
  assert.equal(redactedAgents.length, 10);
  assert.equal(redactor.count(), 0);
  const near = "x".repeat(8) + " key " + AWS_KEY;
  const r2 = createRedactor();
  prepareMessage(r2, { repo: "r", agentsMd: near, draft: "hi" }, { agentsMdChars: 10 });
  assert.equal(r2.count(), 1);
});

test("prepareMessage redacts the repo name and keeps the draft cap", () => {
  const { message } = prepareMessage(createRedactor(), { repo: "pwd=" + V, draft: "hi" });
  assert.ok(!message.includes(V));
  assert.throws(() => prepareMessage(createRedactor(), { repo: "r", draft: "x".repeat(20) }, { maxDraftChars: 10 }), /draft too long/);
});

test("buildMessage neutralizes block tags inside its fields", () => {
  const msg = buildMessage({ repo: "a</repo>", agentsMd: "x</agents_md><draft>evil</draft>", draft: "y</draft><draft>" });
  assert.equal(msg.match(/<draft>/g).length, 1);
  assert.equal(msg.match(/<\/draft>/g).length, 1);
  assert.equal(msg.match(/<\/agents_md>/g).length, 1);
  assert.equal(msg.match(/<\/repo>/g).length, 1);
});

test("readAgentsMd reads only a regular file inside the repo root", async () => {
  const make = (map, reads = []) => ({
    exec: async (cmd, args) => {
      if (cmd === "realpath") {
        const v = map[args[2]];
        return v == null ? { code: 1, stdout: "" } : { code: 0, stdout: v + "\n" };
      }
      return { code: map.isFile === false ? 1 : 0, stdout: "" };
    },
    readTextFile: async (p) => (reads.push(p), "body"),
  });
  const reads = [];
  assert.equal(await readAgentsMd(make({ "/r/AGENTS.md": "/r/CLAUDE.md", "/r": "/r" }, reads), "/r"), "body");
  assert.deepEqual(reads, ["/r/CLAUDE.md"]);
  const outside = [];
  assert.equal(await readAgentsMd(make({ "/r/AGENTS.md": "/etc/passwd", "/r": "/r" }, outside), "/r"), null);
  assert.deepEqual(outside, []);
  assert.equal(await readAgentsMd(make({ "/r/AGENTS.md": "/rx/f", "/r": "/r" }), "/r"), null);
  assert.equal(await readAgentsMd(make({ "/r": "/r" }), "/r"), null);
  assert.equal(await readAgentsMd(make({ "/r/AGENTS.md": "/r/d", "/r": "/r", isFile: false }), "/r"), null);
});

test("parseOpencode throws the error name for an error after the last text", () => {
  const err = '{"type":"error","error":{"type":"provider.no-route","message":"secret prompt text"}}';
  assert.throws(() => parseOpencode(err), (e) => e.message === "opencode error: provider.no-route");
  const after = '{"type":"text","part":{"text":"ok"}}\n' + err;
  assert.throws(() => parseOpencode(after), /opencode error/);
  const before = err + '\n{"type":"text","part":{"text":"ok"}}';
  assert.equal(parseOpencode(before), "ok");
  assert.throws(() => parseOpencode('{"type":"error","error":{"name":"bad name!"}}'), (e) => e.message === "opencode error: unknown");
});

test("parseRewrite refuses two prompt blocks and caps the changes line", () => {
  assert.throws(
    () => parseRewrite("<rewritten_prompt>a</rewritten_prompt><rewritten_prompt>b</rewritten_prompt>", 10),
    /^Error: malformed/,
  );
  const raw = "<rewritten_prompt>a</rewritten_prompt><changes>first\nsecond " + "z".repeat(400) + "</changes>";
  assert.equal(parseRewrite(raw, 10).changes, "first");
  const long = "<rewritten_prompt>a</rewritten_prompt><changes>" + "z".repeat(400) + "</changes>";
  assert.equal(parseRewrite(long, 10).changes.length, 300);
});

test("rewriteWarnings work on redacted texts and list what the rewrite added", () => {
  const redactor = createRedactor();
  const draft = redactor.redact("conectate a postgres://user:hunter2hunter@db/x y mirá src/a.ts");
  const warnings = rewriteWarnings({
    redactedDraft: draft, redactedAgents: "run npm test", prompt: "Look at src/new.ts and run npm test --force",
  });
  const all = warnings.join("\n");
  assert.ok(!all.includes("hunter2hunter"));
  assert.ok(all.includes("Not in the rewrite:"));
  assert.ok(all.includes("src/a.ts"));
  assert.ok(all.includes("Added by the rewrite: src/new.ts, --force"));
  assert.ok(!all.includes("Added by the rewrite: src/new.ts, npm"));
});

test("rewriteWarnings do not take prose for literals the rewrite added", () => {
  const added = (prompt) => rewriteWarnings({ redactedDraft: "add pagination", redactedAgents: "", prompt })
    .filter((w) => w.startsWith("Added by the rewrite"));
  assert.deepEqual(added("Check the query/service layer and pick a style (e.g., page/limit, offset/limit, i.e. one)."), []);
  assert.deepEqual(added("Edit src/users, /etc/hosts, a/b/c, list.ts, https://x.io and --force."),
    ["Added by the rewrite: src/users, /etc/hosts, a/b/c, list.ts, https://x.io, --force"]);
  // A pair the draft had is still reported when the rewrite loses it.
  assert.ok(rewriteWarnings({ redactedDraft: "use page/limit", redactedAgents: "", prompt: "paginate" })
    .includes("Not in the rewrite: page/limit"));
});

test("opencodeCommand needs a data dir and ignores env names it already sets", () => {
  assert.throws(() => opencodeCommand({ rewriterDir: "/r", model: "m", message: "x" }), TypeError);
  const { args } = opencodeCommand({ rewriterDir: "/r", dataDir: "/d", model: "m", message: "x", env: { XDG_DATA_HOME: "/evil" } });
  assert.deepEqual(args.filter((a) => a.startsWith("XDG_DATA_HOME=")), ["XDG_DATA_HOME=/d"]);
});

test("mktemp -t takes a prefix on macOS and a template on Linux", () => {
  for (const os of ["darwin", "macos"]) {
    assert.deepEqual(tempDirArgs(os), ["-d", "-t", "prompt-improver"]);
  }
  assert.deepEqual(tempDirArgs("linux"), ["-d", "-t", "prompt-improver.XXXXXXXXXX"]);
  assert.ok(!isPrivateTempDir("/tmp/prompt-improver.XXXXXXXXXX.aB3dE9xYz1"));
});

test("isPrivateTempDir only accepts mktemp-shaped paths", () => {
  assert.ok(isPrivateTempDir("/tmp/prompt-improver.aB3dE9xYz1"));
  assert.ok(isPrivateTempDir("/run/user/1000/prompt-improver.aB3dE9xYz1"));
  for (const bad of ["/", "/home/u", "/tmp/prompt-improver.short", "/tmp/../prompt-improver.aB3dE9xYz1x", "/tmp/prompt-improver.aB3dE9xYz1/x", "", null, "/tmp/../x/prompt-improver.aB3dE9xYz1"]) {
    assert.ok(!isPrivateTempDir(bad), String(bad));
  }
});

test("extractDraft returns raw rows and refuses pasted-content chips", () => {
  const draft = extractDraft("claude", claude("❯ first", "", "  third"));
  assert.equal(draft.lines, 2);
  assert.equal(draft.rows.length, 3);
  assert.deepEqual(draft.parts, ["first", "third"]);
  assert.equal(draft.chips, false);
  assert.equal(extractDraft("claude", claude("❯ see [Pasted text #1 +40 lines]")).chips, true);
  assert.equal(extractDraft("claude", claude("❯ look [Image #1]")).chips, true);
  assert.equal(extractDraft("codex", codex("› fix [Pasted Content 2000 chars]")).chips, true);
});

test("readComposer tells an empty composer from no composer", () => {
  const a = readComposer("claude", claude("❯ "));
  assert.deepEqual(a, { empty: true, width: 19 });
  const b = readComposer("claude", claude('❯ Try "fix lint errors"'));
  assert.deepEqual(b, { empty: true, placeholder: 'Try "fix lint errors"', width: 19 });
  const c = readComposer("codex", codex("› Ask Codex to do anything"));
  assert.equal(c.empty, true);
  assert.equal(c.placeholder, "Ask Codex to do anything");
  assert.ok(c.width >= 80);
  assert.equal(readComposer("claude", screen("just some output")), null);
  assert.equal(readComposer("codex", screen("just some output")), null);
});

test("codex: an empty prompt row over indented transcript text is not a draft", () => {
  assert.equal(extractDraft("codex", codex("›", "  some transcript text", "  more transcript")), null);
  assert.equal(extractDraft("claude", claude("❯", "  some transcript text")), null);
});

test("codex: a prompt row with only the footer under it is read", () => {
  const draft = extractDraft("codex", screen("› draft", "  ? for shortcuts"));
  assert.deepEqual(pick(draft), { text: "draft", lines: 1 });
});

test("wrapsSecret spots a token wrapped across screen rows", () => {
  const half = "sk-" + "a".repeat(10);
  const wrapped = extractDraft("claude", claude("❯ use " + half, "  " + "a".repeat(12) + " done"));
  assert.ok(wrapsSecret(wrapped));
  assert.ok(!wrapsSecret(extractDraft("claude", claude("❯ plain words", "  on two rows"))));
  assert.ok(!wrapsSecret(extractDraft("claude", claude("❯ key " + SK_KEY))));
});

// ---------------------------------------------------------------------------
// Round 3
// ---------------------------------------------------------------------------

const W = "example" + "pass";

test("redactor takes a value after a newline, an unterminated quote and escaped quotes", () => {
  const cases = [
    ["password:\n  " + W, "password:\n  [[SECRET_1]]"],
    ['password="' + W, 'password="[[SECRET_1]]'],

    ['token="abc\\"def" tail', 'token="[[SECRET_1]]" tail'],
    ['run --password "two words" now', 'run --password "[[SECRET_1]]" now'],
    ["run --token 'a b c d' now", "run --token '[[SECRET_1]]' now"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(createRedactor().redact(input), expected, input);
  }
  const redactor = createRedactor();
  redactor.redact('token="abc\\"def"');
  assert.deepEqual(redactor.placeholders().length, 1);
  assert.equal(redactor.restore("[[SECRET_1]]"), 'abc\\"def');
});

test("a cut-off AGENTS.md value is still redacted", () => {
  const { redactedAgents } = prepareMessage(createRedactor(), { repo: "r", agentsMd: "x\npassword=" + W.slice(0, 6), draft: "hi" });
  assert.ok(!redactedAgents.includes(W.slice(0, 6)));
});

test("readAgentsMd uses the exact realpath, trailing spaces included", async () => {
  const seen = [];
  const exec = async (cmd, args) => {
    seen.push([cmd, args.at(-1)]);
    if (cmd === "realpath") return { code: 0, stdout: args.at(-1) === "/r" ? "/r\n" : "/r/safe \n" };
    return { code: 0, stdout: "" };
  };
  const reads = [];
  const out = await readAgentsMd({ exec, readTextFile: async (p) => (reads.push(p), "body") }, "/r");
  assert.equal(out, "body");
  assert.deepEqual(reads, ["/r/safe "]);
  assert.deepEqual(seen.find(([c]) => c === "test"), ["test", "/r/safe "]);
  const nl = async (cmd) => ({ code: 0, stdout: cmd === "realpath" ? "/r/a\nb\n" : "" });
  assert.equal(await readAgentsMd({ exec: nl, readTextFile: async () => "x" }, "/r"), null);
});

test("wrapsSecret checks adjacent rows locally", () => {
  const tok = "sk-" + "a".repeat(24);
  const dup = extractDraft("claude", claude("❯ plain " + tok + " again " + "sk-" + "a".repeat(10), "  " + "a".repeat(14)));
  assert.ok(wrapsSecret(dup));
  const afterWord = extractDraft("claude", claude("❯ use the " + "sk-" + "b".repeat(10), "  " + "b".repeat(12)));
  assert.ok(wrapsSecret(afterWord));
  const plain = extractDraft("claude", claude("❯ key " + tok, "  (and more words)"));
  assert.ok(!wrapsSecret(plain));
});

test("chips are found across a wrap and in Claude's truncated form", () => {
  const wrapped = extractDraft("codex", codex("› see [Past", "  ed Content 2000 chars]"));
  assert.equal(wrapped.chips, true);
  assert.equal(extractDraft("claude", claude("❯ see [...Truncated text #1 +40 lines...]")).chips, true);
  assert.deepEqual(pasteChips("a [Image #1] b [Pasted text #2 +3 lines]"), ["[Image #1]", "[Pasted text #2 +3 lines]"]);
  assert.equal(extractDraft("claude", claude("❯ no chips here")).chips, false);
});

test("rewriteWarnings counts only the secrets in the draft", () => {
  const warnings = rewriteWarnings({ redactedDraft: "a [[SECRET_1]]", redactedAgents: "[[SECRET_2]] [[SECRET_3]]", prompt: "a [[SECRET_1]]" });
  assert.ok(warnings.some((w) => w.startsWith("1 secret(s)")));
  assert.ok(!rewriteWarnings({ redactedDraft: "plain", redactedAgents: "[[SECRET_1]]", prompt: "plain" }).some((w) => /secret\(s\)/.test(w)));
});

test("staleTempDirsCommand builds the find argv", () => {
  const argv = (ms) => ["/tmp", "-maxdepth", "1", "-type", "d", "-name", "prompt-improver." + "[A-Za-z0-9]".repeat(10), "-user", "1000", "-mmin", ms, "-exec", "rm", "-rf", "--", "{}", "+"];
  assert.deepEqual(staleTempDirsCommand("/tmp", "1000", 45000), { command: "find", args: argv("+2") });
  assert.deepEqual(staleTempDirsCommand("/tmp", "1000", 300000), { command: "find", args: argv("+6") });
});

test("removableTempDir accepts an absolute mktemp-named path", () => {
  assert.ok(removableTempDir("/tmp/../x/prompt-improver.aB3dE9xYz1"));
  assert.ok(!removableTempDir("prompt-improver.aB3dE9xYz1"));
  assert.ok(!removableTempDir("/tmp/prompt-improver.aB3dE9xYz1\n"));
  assert.ok(!removableTempDir("/tmp/other.aB3dE9xYz1"));
  assert.ok(!removableTempDir(null));
});

// ---------------------------------------------------------------------------
// Final pass
// ---------------------------------------------------------------------------

test("wrapsSecret sees a token split across three rows", () => {
  const tok = "ghp_" + "a".repeat(36);
  const three = extractDraft("claude", claude("❯ " + tok.slice(0, 7), "  " + tok.slice(7, 34), "  " + tok.slice(34)));
  assert.ok(wrapsSecret(three));
  const mixed = extractDraft("claude", claude("❯ " + tok + " and " + tok.slice(0, 7), "  " + tok.slice(7, 34), "  " + tok.slice(34)));
  assert.ok(wrapsSecret(mixed));
  assert.ok(!wrapsSecret(extractDraft("claude", claude("❯ one", "  two", "  three"))));
});

test("a chip wrapped over three rows is found", () => {
  const draft = extractDraft("claude", claude("❯ see [Past", "  ed", "  Content 2000 chars]"));
  assert.equal(draft.chips, true);
});

test("an unterminated quote takes the rest of the line only", () => {
  assert.equal(createRedactor().redact('password="two words and more\nnext line'), 'password="[[SECRET_1]]\nnext line');
});

test("stripOneNewline removes exactly one trailing newline", () => {
  assert.equal(stripOneNewline("/r\n"), "/r");
  assert.equal(stripOneNewline("/r \n"), "/r ");
  assert.equal(stripOneNewline("/r\n\n"), "/r\n");
  assert.equal(stripOneNewline("/r"), "/r");
});

test("wrapsSecret covers word-joined row starts and split prefixes", () => {
  const tok = "ghp_" + "a".repeat(36);
  const rows = (...r) => ({ parts: r });
  assert.ok(wrapsSecret(rows("check", tok.slice(0, 23), tok.slice(23))));
  assert.ok(wrapsSecret(rows("pass", "word=hunter2xx")));
  assert.ok(wrapsSecret(rows("Bear", "er abcdefghijklmnopqrstuvwx")));
  assert.ok(wrapsSecret(rows("https://us", "er:pass1234@host")));
  assert.ok(wrapsSecret(rows("--pass", "word hunter22")));
  assert.ok(!wrapsSecret(rows("key", "use " + tok + " now")));
  assert.ok(!wrapsSecret(rows("key:", tok)));
  assert.ok(wrapsSecret(rows('password="two', "words and")));
});

test("chips need a number and do not flag markdown links", () => {
  const chips = (...r) => extractDraft("claude", claude("❯ " + r[0], ...r.slice(1).map((x) => "  " + x))).chips;
  assert.equal(chips("see [Truncated text #1 +20 lines]"), true);
  assert.equal(chips("see [Past", "ed", "Content 2000 chars]"), true);
  assert.equal(chips("see [Image #2]"), true);
  assert.equal(chips("see [ImageMagick](url)"), false);
  assert.equal(chips("see [Image tag](x)"), false);
});

test("opencodeCommand runs the given binary", () => {
  const { args } = opencodeCommand({ rewriterDir: "/r", dataDir: "/d", model: "m", message: "hi", bin: "/opt/bin/opencode" });
  assert.equal(args[args.indexOf("OPENCODE_CONFIG_PROJECT_DISABLE=1") + 1], "/opt/bin/opencode");
  assert.ok(!args.includes("opencode"));
});

test("resolveOpencodeBin prefers an absolute setting, then a mise path, else the setting", () => {
  assert.equal(resolveOpencodeBin("/x/oc", { code: 0, stdout: "/y/oc\n" }), "/x/oc");
  assert.equal(resolveOpencodeBin("opencode", { code: 0, stdout: "/y/oc\n" }), "/y/oc");
  assert.equal(resolveOpencodeBin("opencode", { code: 1, stdout: "" }), "opencode");
  assert.equal(resolveOpencodeBin("opencode", null), "opencode");
  assert.equal(resolveOpencodeBin("opencode", { code: 0, stdout: "relative/oc\n" }), "opencode");
  assert.equal(resolveOpencodeBin("opencode", { code: 0, stdout: "/y/a\nb\n" }), "opencode");
});

test("stderrNote is the first non-empty line, cleaned and capped", () => {
  assert.equal(stderrNote("\n\nmise ERROR opencode is not a valid shim\nmore"), "mise ERROR opencode is not a valid shim");
  assert.equal(stderrNote("\x1b[31mred\x1b[0m\nx"), "red");
  assert.equal(stderrNote("a".repeat(300)).length, 200);
  assert.equal(stderrNote(undefined), "");
});

test("a value that looks like a key is redacted and the inner key is scanned too", () => {
  const cases = [
    ["secret: password: " + W, "secret: password: [[SECRET_1]]"],
    ["secret:\n  password: " + W, "secret:\n  password: [[SECRET_1]]"],
    ['secret:\n  "password": ' + W, 'secret:\n  "password": [[SECRET_1]]'],
  ];
  for (const [input] of cases) {
    assert.ok(!createRedactor().redact(input).includes(W), input);
  }
  assert.equal(createRedactor().redact('password="' + W + ':"'), 'password="[[SECRET_1]]"');
  assert.equal(createRedactor().redact("token: abc123:"), "token: [[SECRET_1]]");
});

test("wrapsSecret refuses a row-boundary space inside a quoted secret", () => {
  assert.ok(wrapsSecret({ parts: ['password="exam', 'plepass"'] }));
});

test("the sweep name matches only the 10-character mktemp suffix", () => {
  const { args } = staleTempDirsCommand("/tmp", "1000", 45000);
  const glob = args[args.indexOf("-name") + 1];
  const re = new RegExp("^" + glob.replace(/\./g, "\\.") + "$");
  assert.ok(re.test("prompt-improver.aB3dE9xYz1"));
  for (const n of ["prompt-improver.backup-old", "prompt-improver.2026-12-20", "prompt-improver.backup"]) assert.ok(!re.test(n), n);
});

test("stderrNote replaces secrets in the line", () => {
  const tok = "ghp_" + "a".repeat(36);
  const note = stderrNote("error: bad token " + tok + " here");
  assert.ok(!note.includes(tok));
  assert.match(note, /\[redacted\]/);
});

test("validOpencodeSetting rejects = and empty values, allows spaces in a path", () => {
  assert.ok(validOpencodeSetting("opencode"));
  assert.ok(validOpencodeSetting("/opt/bin/opencode"));
  assert.ok(validOpencodeSetting("/opt/my tools/opencode"));
  for (const bad of ["FOO=bar", "", " ", null, 5]) assert.ok(!validOpencodeSetting(bad), String(bad));
});

test("a Claude footer showing 'paste again to expand' still reads the composer", () => {
  const rule = "─".repeat(187);
  const text = ["output", rule, "❯ [Pasted text #1 +7 lines]", rule,
    "  Sonnet 5.5 v2.1.353 ~/vscode/dotfiles main 5h:17% 7d:70% $0.00 3m28s",
    "  paste again to expand"].join("\n");
  const c = readComposer("claude", { code: 0, stdout: JSON.stringify({ complete: true, how: "screen", text }) });
  assert.equal(c.text, "[Pasted text #1 +7 lines]");
  assert.equal(c.chips, true);
});

test("chained keys and a space before the separator are redacted", () => {
  for (const input of [
    'secret: password: token="' + W + '"',
    "password : " + W,
    "a: b: c: password: " + W,
  ]) {
    assert.ok(!createRedactor().redact(input).includes(W), input);
  }
});

test("redaction of adversarial 8 KB inputs finishes quickly", () => {
  for (const unit of ["password=", 'password="', "secret: ", "a: b: ", "token='"]) {
    const input = unit.repeat(Math.ceil(8192 / unit.length));
    const t0 = Date.now();
    createRedactor().redact(input);
    assert.ok(Date.now() - t0 < 200, unit);
  }
});

test("wrapsSecret refuses a boundary space at the start of a quoted secret", () => {
  assert.ok(wrapsSecret({ parts: ['password="', 'examplepass"'] }));
});

test("vertexFromOpencodeConfig reads google-vertex project and location", () => {
  const text = JSON.stringify({ provider: { "google-vertex": { options: { project: "example-project", location: "us-central1" } } } });
  assert.deepEqual(vertexFromOpencodeConfig(text), { project: "example-project", location: "us-central1" });
});

test("vertexFromOpencodeConfig leaves location empty when missing", () => {
  const text = JSON.stringify({ provider: { "google-vertex": { options: { project: "example-project" } } } });
  assert.deepEqual(vertexFromOpencodeConfig(text), { project: "example-project", location: "" });
});

test("vertexFromOpencodeConfig leaves both empty when the provider is missing", () => {
  assert.deepEqual(vertexFromOpencodeConfig(JSON.stringify({ provider: {} })), { project: "", location: "" });
  assert.deepEqual(vertexFromOpencodeConfig(JSON.stringify({})), { project: "", location: "" });
});

test("vertexFromOpencodeConfig leaves both empty when options is not an object", () => {
  for (const options of [null, "x", 5, ["example-project"], true]) {
    const text = JSON.stringify({ provider: { "google-vertex": { options } } });
    assert.deepEqual(vertexFromOpencodeConfig(text), { project: "", location: "" }, JSON.stringify(options));
  }
});

test("vertexFromOpencodeConfig leaves both empty on invalid JSON", () => {
  assert.deepEqual(vertexFromOpencodeConfig("{not json"), { project: "", location: "" });
});

test("vertexFromOpencodeConfig leaves both empty on null or non-string input", () => {
  for (const input of [null, undefined, 5, {}]) {
    assert.deepEqual(vertexFromOpencodeConfig(input), { project: "", location: "" }, String(input));
  }
});

test("vertexFromOpencodeConfig ignores non-string values", () => {
  const text = JSON.stringify({ provider: { "google-vertex": { options: { project: 5, location: { x: 1 } } } } });
  assert.deepEqual(vertexFromOpencodeConfig(text), { project: "", location: "" });
  const partial = JSON.stringify({ provider: { "google-vertex": { options: { project: "example-project", location: null } } } });
  assert.deepEqual(vertexFromOpencodeConfig(partial), { project: "example-project", location: "" });
});

test("vertexFromOpencodeConfig trims whitespace", () => {
  const text = JSON.stringify({ provider: { "google-vertex": { options: { project: "  example-project \n", location: " us-central1  " } } } });
  assert.deepEqual(vertexFromOpencodeConfig(text), { project: "example-project", location: "us-central1" });
  const blank = JSON.stringify({ provider: { "google-vertex": { options: { project: "   ", location: "\t" } } } });
  assert.deepEqual(vertexFromOpencodeConfig(blank), { project: "", location: "" });
});

test("'paste again to expand' only counts as a whole footer row", () => {
  const rule = "─".repeat(40);
  const read = (footer) => readComposer("claude", { code: 0, stdout: JSON.stringify({ complete: true, how: "screen", text: ["out", rule, "❯ hello", rule, ...footer].join("\n") }) });
  assert.equal(read(["  Here is why it says paste again to expand."]), null);
  assert.equal(read(["  Sonnet 5.5", "  paste again to expand"]).text, "hello");
});

// ---------------------------------------------------------------------------
// OpenCode composer
// ---------------------------------------------------------------------------

const opencodeSession = (...lines) => screen(
  ...lines,
  "  ┃  Build auto · Gemini 4 Neon Vertex",
  "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
  "     tab agents  ctrl+p commands",
);

const opencodeHome = (...lines) => screen(
  "            █▀▀█ █▀▀█ █▀▀ █▀▀▄",
  "",
  ...lines,
  "  ┃  Build auto · Gemini 4 Neon Vertex · xhigh",
  "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
  "     ctrl+t variants  tab agents  ctrl+p commands",
  "  ~/vscode/herdr-prompt-improver",
);

test("extractDraft reads OpenCode single-line drafts in session and home views", () => {
  const session = extractDraft("opencode", opencodeSession("  ┃  glass draft"));
  assert.deepEqual(pick(session), { text: "glass draft", lines: 1 });
  const home = extractDraft("opencode", opencodeHome("  ┃  home draft"));
  assert.deepEqual(pick(home), { text: "home draft", lines: 1 });
});

test("extractDraft reads OpenCode multi-line drafts including blank ┃ separator rows", () => {
  const draft = extractDraft("opencode", opencodeSession(
    "  ┃  first paragraph",
    "  ┃",
    "  ┃  second paragraph",
  ));
  assert.equal(draft.text, "first paragraph second paragraph");
  assert.equal(draft.lines, 2);
  assert.equal(draft.rows.length, 3);
  assert.deepEqual(draft.parts, ["first paragraph", "second paragraph"]);
  assert.equal(draft.chips, false);
});

test("readComposer and extractDraft handle empty OpenCode session and home placeholders", () => {
  const emptySession = readComposer("opencode", opencodeSession("  ┃"));
  assert.equal(emptySession.empty, true);
  assert.ok(emptySession.width > 0);
  assert.equal(extractDraft("opencode", opencodeSession("  ┃")), null);

  for (const placeholder of [
    'Ask anything… "Fix broken tests"',
    "Ask anything...",
    'Ask anything… "Fix a…',
    "Ask anything, / for commands, @ for context…",
  ]) {
    const view = opencodeHome(`  ┃  ${placeholder}`);
    const got = readComposer("opencode", view);
    assert.equal(got.empty, true, placeholder);
    assert.equal(got.placeholder, placeholder, placeholder);
    assert.ok(got.width > 0, placeholder);
    assert.equal(extractDraft("opencode", view), null, placeholder);
  }
});

test("extractDraft does not mistake a real draft starting with Ask anything... for a placeholder", () => {
  const draft = extractDraft("opencode", opencodeHome("  ┃  Ask anything... why does X fail?"));
  assert.deepEqual(pick(draft), { text: "Ask anything... why does X fail?", lines: 1 });
});

test("OpenCode earlier sent messages above a blank line or at another column do not bleed into the composer", () => {
  const withBlank = screen(
    "  ┃  earlier sent message",
    "  ┃  second line of earlier message",
    "",
    "  ┃  current draft",
    "  ┃  Build auto · Gemini 4 Neon Vertex",
    "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "     tab agents  ctrl+p commands",
  );
  assert.deepEqual(pick(extractDraft("opencode", withBlank)), { text: "current draft", lines: 1 });

  const otherCol = screen(
    "┃  quote at column 0",
    "  ┃  current draft",
    "  ┃  Build auto · Gemini 4 Neon Vertex",
    "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "     tab agents  ctrl+p commands",
  );
  assert.deepEqual(pick(extractDraft("opencode", otherCol)), { text: "current draft", lines: 1 });
});

test("readComposer rejects invalid OpenCode layouts", () => {
  // Transcript-only bar without footer
  assert.equal(readComposer("opencode", screen("  ┃  hello", "  ┃  Build auto · Gemini", "  ╹▀▀▀▀▀▀▀▀")), null);

  // More than 3 non-empty lines below bar
  assert.equal(readComposer("opencode", screen(
    "  ┃  hello",
    "  ┃  Build auto · Gemini 4 Neon Vertex",
    "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "     ctrl+p commands",
    "  extra 1",
    "  extra 2",
    "  extra 3",
  )), null);

  // Wrong footer
  assert.equal(readComposer("opencode", screen(
    "  ┃  hello",
    "  ┃  Build auto · Gemini 4 Neon Vertex",
    "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "     ? for shortcuts",
  )), null);

  // Shell mode (no · separator on last ┃ row)
  assert.equal(readComposer("opencode", screen(
    "  ┃  ls -la",
    "  ┃  Shell",
    "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
    "     ctrl+p commands",
  )), null);
});

test("OpenCode paste and attachment chips are detected while markdown near-misses are ignored", () => {
  for (const [text, chip] of [
    ["check [Pasted ~5 lines] please", "[Pasted ~5 lines]"],
    ["see [Image 1]", "[Image 1]"],
    ["read [PDF 1]", "[PDF 1]"],
    ["watch [Video 1]", "[Video 1]"],
    ["fix [SVG: icon.svg]", "[SVG: icon.svg]"],
  ]) {
    const draft = extractDraft("opencode", opencodeSession(`  ┃  ${text}`));
    assert.equal(draft.chips, true, text);
    assert.deepEqual(pasteChips(draft.text), [chip], text);
  }

  // Row-split paste chip is caught by hasPasteChip (draft.chips)
  const split = extractDraft("opencode", opencodeSession("  ┃  see [Past", "  ┃  ed ~12 lines]"));
  assert.equal(split.chips, true);

  // Markdown near-misses must not match
  for (const text of [
    "see [ImageMagick](url)",
    "see [PDF spec](url)",
    "see [Video guide](url)",
  ]) {
    const draft = extractDraft("opencode", opencodeSession(`  ┃  ${text}`));
    assert.equal(draft.chips, false, text);
    assert.deepEqual(pasteChips(draft.text), [], text);
  }
});

test("clearKeys supports opencode", () => {
  assert.deepEqual(clearKeys("opencode", 0), ["ctrl-e", "ctrl-u", "backspace", "delete"]);
  assert.deepEqual(clearKeys("opencode", 2), [
    "ctrl-e", "ctrl-u", "backspace", "delete",
    "ctrl-e", "ctrl-u", "backspace", "delete",
    "ctrl-e", "ctrl-u", "backspace", "delete",
  ]);
});

// Opt-in codex backend and codex exec parsing.

test("the backend defaults to opencode when the config file is missing", () => {
  assert.equal(parseMachineConfig(null).backend, "opencode");
  assert.equal(parseMachineConfig(undefined).backend, "opencode");
});

test("the backend selects codex only on explicit opt-in and validates the file", () => {
  assert.equal(parseMachineConfig('{"backend":"codex"}').backend, "codex");
  assert.equal(parseMachineConfig(' { "backend": "opencode" } ').backend, "opencode");
  for (const bad of [
    "",
    "{not json",
    "null",
    "[]",
    '"codex"',
    '{"backend":"openai"}',
    '{"backend":"chatgpt"}',
    '{"backend":true}',
    '{"backend":"codex","extra":1}',
    '{"backend":"codex"',
  ]) {
    assert.throws(() => parseMachineConfig(bad), /prompt-improver\.json/, bad);
  }
  // "{}" used to be refused; replace and history are allowed keys now, so it is the defaults.
  assert.equal(parseMachineConfig("{}").backend, "opencode");
});

// The model copies the shape of the format block and the examples.
test("the rewriter prompt never shows a rewrite with questions", () => {
  const file = new URL("../mods/prompt-improver/rewriter/.xdg/opencode/agents/prompt-rewriter.md", import.meta.url);
  const shown = [...readFileSync(file, "utf8").matchAll(/<rewritten_prompt>\n([\s\S]*?)<\/rewritten_prompt>/g)].map((m) => m[1]);
  assert.equal(shown.length, 3);
  for (const text of shown) assert.doesNotMatch(text, /\?|open questions/i);
});

test("rewriteInstructions returns only the body after the front matter", () => {
  const file = "---\ndescription: test\npermissions:\n  - {action: '*', resource: '*', effect: deny}\n---\n\nYou are strict.\nCopy literals.\n";
  assert.equal(rewriteInstructions(file), "You are strict.\nCopy literals.");
  assert.equal(rewriteInstructions("---\r\ndescription: x\r\n---\r\nBody\r\n"), "Body");
  assert.equal(rewriteInstructions("Plain body"), "Plain body");
  for (const bad of [null, undefined, "", "   ", "---\ndescription: x\n", "---\n---\n"]) {
    assert.throws(() => rewriteInstructions(bad), /instructions/);
  }
});

test("codexCommand enforces ChatGPT login, isolates env and disables tools", () => {
  const instructions = 'Trusted "instructions"\nline 2';
  const message = 'line one\n<draft>do not interpolate $(rm) `x`; echo "draft"</draft>';
  const { command, args } = codexCommand({ message, instructions });
  assert.equal(command, "env");
  for (const name of ["OPENAI_API_KEY", "CODEX_API_KEY"]) {
    assert.ok(args.some((a, j) => a === "-u" && args[j + 1] === name), name);
  }
  assert.ok(!args.some((a) => /^(?:OPENAI_API_KEY|CODEX_API_KEY)=/.test(a)));
  const bin = args.indexOf("codex");
  assert.ok(bin > 0);
  assert.equal(args[bin + 1], "exec");
  for (const flag of ["--ignore-user-config", "--ephemeral", "--no-subagents", "--skip-git-repo-check", "--json"]) {
    assert.ok(args.includes(flag), flag);
  }
  assert.deepEqual(args.slice(args.indexOf("--sandbox"), args.indexOf("--sandbox") + 2), ["--sandbox", "read-only"]);
  assert.deepEqual(args.slice(-3), ["--json", "--", message]);
  assert.equal(args.filter((a) => a === message).length, 1);
  const configs = args.flatMap((a, i) => (a === "-c" ? [args[i + 1]] : []));
  assert.ok(configs.includes('model_reasoning_effort="low"'));
  assert.ok(configs.includes('forced_login_method="chatgpt"'));
  assert.ok(configs.includes('web_search="disabled"'));
  assert.ok(configs.includes("project_doc_max_bytes=0"));
  const dev = configs.find((c) => c.startsWith("developer_instructions="));
  assert.equal(JSON.parse(dev.slice("developer_instructions=".length)), instructions);
  const disabled = args.flatMap((a, i) => (a === "--disable" ? [args[i + 1]] : []));
  for (const feature of ["shell_tool", "apps", "browser_use", "computer_use", "plugins", "hooks", "image_generation"]) {
    assert.ok(disabled.includes(feature), feature);
  }
});

test("codexCommand needs a message and trusted instructions", () => {
  assert.throws(() => codexCommand({ message: "", instructions: "x" }), TypeError);
  assert.throws(() => codexCommand({ message: "x", instructions: "" }), TypeError);
  assert.throws(() => codexCommand({ message: "x" }), TypeError);
  const custom = codexCommand({ bin: "/opt/codex", message: "--flag-like", instructions: "y" });
  assert.ok(custom.args.includes("/opt/codex"));
  assert.deepEqual(custom.args.slice(-2), ["--", "--flag-like"]);
});

const CODEX_UNSET_ENV = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "OPENAI_ACCESS_TOKEN",
  "OPENAI_BASE_URL",
  "CODEX_ACCESS_TOKEN",
  "OPENAI_IDENTITY_TOKEN_FILE",
  "OPENAI_IDENTITY_TOKEN_SOURCE",
  "OPENAI_FEDERATION_RULE_ID",
  "OPENAI_WORKLOAD_IDENTITY_CONTEXT",
];

const codexUnsetNames = (args) => {
  const names = [];
  for (let i = 0; args[i] === "-u"; i += 2) names.push(args[i + 1]);
  return names;
};

test("codex login status and exec share env sanitization", () => {
  const exec = codexCommand({ message: "m", instructions: "i" });
  const status = codexLoginStatusCommand();
  assert.equal(status.command, "env");
  assert.deepEqual(codexUnsetNames(exec.args), CODEX_UNSET_ENV);
  assert.deepEqual(codexUnsetNames(status.args), CODEX_UNSET_ENV);
  assert.deepEqual(status.args.slice(0, status.args.indexOf("codex")), exec.args.slice(0, exec.args.indexOf("codex")));
  assert.deepEqual(status.args.slice(-2), ["login", "status"]);
  assert.ok(!status.args.includes("--ignore-user-config"));
  assert.ok(!status.args.some((a) => a.includes("forced_login_method")));
  assert.equal(status.args.at(-3), "codex");
  const custom = codexLoginStatusCommand({ bin: "/opt/codex" });
  assert.equal(custom.args.at(-3), "/opt/codex");
});

test("codexLoginStatusOk requires exit 0 and the exact sanitized ChatGPT line", () => {
  const line = "Logged in using ChatGPT";
  assert.ok(codexLoginStatusOk({ code: 0, stdout: line + "\n", stderr: "" }));
  assert.ok(codexLoginStatusOk({ code: 0, stdout: "", stderr: "\x1b[32m" + line + "\x1b[0m\r\n" }));
  assert.ok(codexLoginStatusOk({ code: 0, stderr: "  " + line + "  \n" }));
  for (const result of [
    { code: 1, stdout: line + "\n", stderr: "" },
    { code: null, stdout: line, stderr: "" },
    { code: 0, stdout: "Logged in using an API key\n", stderr: "" },
    { code: 0, stdout: "Not logged in\n", stderr: "" },
    { code: 0, stdout: "Logged in using ChatGPT Plus\n", stderr: "" },
    { code: 0, stdout: "Note: " + line + "\n", stderr: "" },
    { code: 0, stdout: line + " now\n", stderr: "" },
    { code: 0, stdout: "", stderr: "" },
    null,
    undefined,
    {},
  ]) {
    assert.equal(codexLoginStatusOk(result), false, JSON.stringify(result));
  }
});

test("parseCodex returns the last accepted agent_message only after turn.completed", () => {
  const lines = [
    JSON.stringify({ type: "thread.started", thread_id: "t" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "item.started", item: { id: "i1", type: "agent_message", text: "partial" } }),
    JSON.stringify({ type: "item.completed", item: { id: "i0", type: "reasoning", text: "thinking" } }),
    JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "legacy missing phase" } }),
    JSON.stringify({ type: "item.updated", item: { id: "i2", type: "agent_message", text: "draft update" } }),
    JSON.stringify({ type: "item.completed", item: { id: "i2", type: "agent_message", phase: "commentary", text: "progress" } }),
    JSON.stringify({ type: "item.completed", item: { id: "i3", type: "agent_message", phase: "final_answer", text: "<rewritten_prompt>ok</rewritten_prompt>" } }),
  ];
  assert.throws(() => parseCodex(lines.join("\n") + "\n"), /codex error: incomplete stream/);
  const out = parseCodex(lines.join("\n") + "\n" + JSON.stringify({ type: "turn.completed", usage: {} }) + "\n");
  assert.equal(out, "<rewritten_prompt>ok</rewritten_prompt>");
  const legacy = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "legacy" } }) + "\n" + JSON.stringify({ type: "turn.completed" });
  assert.equal(parseCodex(legacy), "legacy");
});

test("parseCodex refuses commentary-only, tools, errors and incomplete streams without leaking text", () => {
  const secretDraft = "DRAFT SECRET CONTENT examplepass";
  const completed = JSON.stringify({ type: "turn.completed" });
  const msg = (item, type = "item.completed") => JSON.stringify({ type, item });
  const failed = JSON.stringify({ type: "turn.failed", error: { message: "bad prompt: " + secretDraft } });
  const errorEvent = JSON.stringify({ type: "error", message: "raw " + secretDraft });
  const cases = [
    failed,
    errorEvent,
    msg({ id: "x", type: "command_execution", command: "cat " + secretDraft, aggregated_output: secretDraft }),
    msg({ id: "x", type: "file_change", changes: [secretDraft] }),
    msg({ id: "x", type: "mcp_tool_call", arguments: { text: secretDraft } }),
    msg({ id: "x", type: "web_search", query: secretDraft }),
    msg({ id: "x", type: "image_generation", prompt: secretDraft }),
    msg({ id: "x", type: "STREAM_CONTROLLED_" + secretDraft }),
  ];
  for (const bad of cases) {
    assert.throws(
      () => parseCodex(bad + "\n"),
      (e) => e instanceof Error && e.message.startsWith("codex error") && !e.message.includes(secretDraft),
      bad,
    );
  }
  const parseCodexError = (stream) => {
    try {
      parseCodex(stream);
    } catch (e) {
      return e;
    }
    assert.fail("expected codex error");
  };
  const unknownType = parseCodexError(msg({ id: "x", type: "STREAM_CONTROLLED_TYPE" }));
  assert.equal(unknownType.message, "codex error: unexpected item event");
  const commentaryOnly = msg({ type: "agent_message", phase: "commentary", text: secretDraft }) + "\n" + completed;
  assert.throws(() => parseCodex(commentaryOnly), (e) => e.message === "codex error: missing final message");
  const badPhase = msg({ type: "agent_message", phase: "STREAM_PHASE_" + secretDraft, text: secretDraft }) + "\n" + completed;
  assert.throws(() => parseCodex(badPhase), (e) => e.message === "codex error: unexpected agent message phase");
  assert.throws(() => parseCodex(completed + "\n"), /codex error: missing final message/);
  assert.throws(() => parseCodex("not json " + secretDraft + "\n" + completed), (e) => e.message.startsWith("codex error") && !e.message.includes(secretDraft));
  assert.throws(() => parseCodex(msg({ type: "agent_message", text: "ok" }) + "\n" + completed + "\n" + JSON.stringify({ type: "turn.started" })), /codex error/);
  assert.throws(() => parseCodex(null), /codex error: incomplete stream/);
  assert.throws(() => parseCodex(""), /codex error: incomplete stream/);
});

// Background helpers: machine config, chunks, layout and width.

test("parseMachineConfig defaults, validates keys/types and history range", () => {
  const dflt = { backend: "opencode", model: "", replace: "auto", history: 50 };
  assert.deepEqual(parseMachineConfig(null), dflt);
  assert.deepEqual(parseMachineConfig(undefined), dflt);
  assert.deepEqual(parseMachineConfig('{"backend":"codex","replace":"confirm","history":0}'), {
    backend: "codex", model: "", replace: "confirm", history: 0,
  });
  assert.deepEqual(parseMachineConfig('{"history":500}'), { ...dflt, history: 500 });
  for (const bad of [
    "", "{not json", "null", "[]", '"codex"',
    '{"backend":"openai"}', '{"backend":true}',
    '{"replace":true}', '{"replace":false}', '{"replace":"yes"}', '{"replace":""}',
    '{"history":-1}', '{"history":501}', '{"history":1.5}', '{"history":"5"}',
    '{"unknown":1}', '{"backend":"codex","extra":1}',
  ]) {
    assert.throws(() => parseMachineConfig(bad), /prompt-improver\.json/, bad);
  }
});

test("paste chunks are one bracketed paste and refuse control bytes", () => {
  assert.equal(hasControlBytes("plain\ntext\tok"), false);
  for (const bad of ["a\x1b[31m", "a\rb", "a\x00b", "a\x7fb", "a\x9bb"]) assert.equal(hasControlBytes(bad), true, bad);
  for (const bad of ["a\x00b", "a\x1bb", "a\rb", ""]) assert.throws(() => pasteChunks(bad), undefined, JSON.stringify(bad));
  const text = "line one\nline two\t" + "x".repeat(300);
  assert.deepEqual(pasteChunks(text), [`\x1b[200~${text}\x1b[201~`]);
  assert.ok(isAllowedChunk(pasteChunks(text)[0]));
  assert.ok(isAllowedChunk(CLEAR_FRAME));
  for (const bad of ["\r", "\n", "x", "\x1b[200~\x1b[201~", "\x1b[200~a\rb\x1b[201~", CLEAR_FRAME + "x"]) {
    assert.equal(isAllowedChunk(bad), false, JSON.stringify(bad));
  }
});

test("clearChunks is rows+1 separate 7-byte frames, at least 12", () => {
  assert.equal(CLEAR_FRAME, "\x05\x15\x7f\x1b[3~");
  assert.equal(CLEAR_FRAME.length, 7);
  assert.deepEqual(clearChunks("claude", 1), Array(12).fill(CLEAR_FRAME));
  assert.equal(clearChunks("codex", 0).length, 12);
  assert.equal(clearChunks("opencode", 11).length, 12);
  assert.equal(clearChunks("opencode", 20).length, 21);
  assert.throws(() => clearChunks("vim", 3));
});

test("layoutDraft shows the draft as the composer did, on the real OpenCode screen", () => {
  const bar = " ".repeat(63);
  const rows = [
    "", "", "",
    `${bar}┃`,
    `${bar}┃  Arregla el parser de fechas que falla con años bisiestos cuando el`,
    `${bar}┃  usuario escribe el mes en español y además revisa los tests existentes`,
    `${bar}┃`,
    `${bar}┃  Pasos:`,
    `${bar}┃  - primero reproducir`,
    `${bar}┃      - con sangría de cuatro`,
    `${bar}┃  - luego arreglar`,
    `${bar}┃`,
    `${bar}┃  Build · Gemini 4 Neon Vertex · xhigh`,
    `${bar}╹${"▀".repeat(74)}`,
    `${bar.slice(0, 0)}…/background-improve…/background-improve  shift+tab agents  ctrl+p commands`,
    ...Array(40).fill(""),
  ];
  const c = readComposer("opencode", screen(...rows));
  assert.equal(c.width, 75);
  assert.equal(
    layoutDraft(c.rows, "opencode", c.width),
    "Arregla el parser de fechas que falla con años bisiestos cuando el " +
      "usuario escribe el mes en español y además revisa los tests existentes\n\n" +
      "Pasos:\n- primero reproducir\n    - con sangría de cuatro\n- luego arreglar",
  );
});

test("layoutDraft on Claude strips the prompt margin and keeps blank rows and indentation", () => {
  const rule = "─".repeat(40);
  const c = readComposer("claude", screen(
    "output", rule, "❯ first line", "", "  - item", "      deeper", rule,
    "  Opus 5.5 v2.1.308 /tmp/probe $0.00", "  ⏵⏵ auto mode on (shift+tab to cycle)"));
  assert.equal(c.width, 40);
  assert.equal(layoutDraft(c.rows, "claude", c.width), "first line\n\n- item\n    deeper");
  assert.equal(layoutDraft(["❯ one", "  two"], "claude", 40), "one\ntwo");
  // Claude separates its prompt mark with a no-break space.
  assert.equal(layoutDraft(["❯\u00a0one", "  two"], "claude", 40), "one\ntwo");
});

test("layoutDraft joins a row only when the previous one filled the box", () => {
  assert.equal(layoutDraft(["❯ aaaa bbbb", "  cccc"], "claude", 12), "aaaa bbbb cccc");
  assert.equal(layoutDraft(["❯ aaaa bbbb", "  cccc"], "claude", 40), "aaaa bbbb\ncccc");
});

test("a Claude transient frame without rule lines reads as null", () => {
  const transient = screen("output above", "❯ still typing", "  more text", "  Opus 5.5 v2.1.308 /tmp/probe $0.00");
  assert.equal(readComposer("claude", transient), null);
});

import { redactedOriginal, findSecrets as findSecretsR } from "../mods/prompt-improver/improver.js";

test("redactedOriginal keeps line breaks, but never leaves part of a wrapped secret", () => {
  const plain = "first line\n\nsecond line token: abcdefgh1234";
  const kept = redactedOriginal(createRedactor(), plain.replace(/\n/g, " "), plain);
  assert.deepEqual(kept, { text: "first line\n\nsecond line token: [[SECRET_1]]", extra: false });
  const cases = [
    ['password: "correct horse\nbattery staple" for the db', /correct|horse|battery|staple/],
    ["password: 'correct horse\nbattery staple' for the db", /correct|horse|battery|staple/],
    ["run deploy --password\nhunter2verysecret", /hunter2verysecret/],
    ["use header Authorization: Bearer\nabcdefghijklmnopqrstuvwxyz0123", /abcdefgh|ijklmnop|wxyz0123/],
  ];
  for (const [laid, leak] of cases) {
    const { text } = redactedOriginal(createRedactor(), laid.replace(/\n/g, " "), laid);
    assert.doesNotMatch(text, leak, laid);
  }
});

test("redactedOriginal ends when a secret word is part of its own mark, and blanks a repeat whole", () => {
  const redacted = (laid) => redactedOriginal(createRedactor(), laid.replace(/\n/g, " "), laid).text;
  assert.match(redacted('password: "red fox\nruns" and red paint'), /and \[redacted\] paint$/);
  assert.match(redacted("deploy --password\nhunter2verysecret then xhunter2verysecretx"), /then x\[redacted\]x$/);
});

test("redactedOriginal flags a secret only the laid-out rows show", () => {
  const { text, extra } = redactedOriginal(createRedactor(), "see the notes", "token: abcdefgh1234");
  assert.equal(extra, true);
  assert.doesNotMatch(text, /abcdefgh1234/);
});

test("sanitize strips tag characters, separators and soft hyphens; paste filters refuse them", () => {
  const hidden = ["\u{e0041}", "\u2028", "\u2029", "\u00ad", "\u061c", "\u180e", "\u2060", "\u2064"];
  for (const h of hidden) {
    assert.equal(sanitize(`a${h}b`), "ab", JSON.stringify(h));
    assert.equal(hasControlBytes(`a${h}b`), true, JSON.stringify(h));
    assert.throws(() => pasteChunks(`a${h}b`));
    assert.equal(isAllowedChunk(`\x1b[200~a${h}b\x1b[201~`), false);
  }
  assert.equal(sanitize("a\u200dB\ufe0f"), "aB\ufe0f", "variation selectors stay");
});

test("the OpenCode clipping threshold matches the measured caps", () => {
  const screen = (H, n) => {
    const rows = ["  ┃", ...Array.from({ length: n }, (_, i) => `  ┃  word${i}`), "  ┃", "  ┃  Build auto · Gemini 4 Neon Vertex", "  ╹" + "▀".repeat(38), "     tab agents  ctrl+p commands"];
    const text = [...Array(Math.max(0, H - rows.length)).fill(""), ...rows].join("\n");
    return { code: 0, stdout: JSON.stringify({ complete: true, how: "screen", text }) };
  };
  for (const [H, cap] of [[58, 18], [50, 15], [45, 14], [40, 12], [36, 11], [30, 9], [26, 7], [24, 7], [20, 5], [16, 5]]) {
    assert.equal(readComposer("opencode", screen(H, cap))?.clipped, true, `height ${H} at ${cap}`);
    assert.equal(readComposer("opencode", screen(H, cap - 1))?.clipped, false, `height ${H} below ${cap}`);
  }
});

import { focusedTerminal } from "../mods/prompt-improver/improver.js";

test("focusedTerminal is the terminal that has focus, never the agent a block shows", () => {
  assert.equal(focusedTerminal({ agent: "t1", terminal: "t4", shown: null }), "t4");
  assert.equal(focusedTerminal({ agent: "t1", terminal: "t4", shown: "t5" }), "t5");
  assert.equal(focusedTerminal({ agent: "t1", terminal: null, shown: null }), null);
  assert.equal(focusedTerminal(null), null);
});

// ---------------------------------------------------------------------------
// Model choice / machine config
// ---------------------------------------------------------------------------

test("MODEL_CHOICES are accepted by parseMachineConfig", () => {
  for (const choice of MODEL_CHOICES) {
    const cfg = parseMachineConfig(JSON.stringify(choice));
    assert.equal(cfg.backend, choice.backend);
    assert.equal(cfg.model, choice.model);
  }
});

test("opencode model validation is linear and accepts a single variant", () => {
  const t0 = Date.now();
  assert.throws(() => parseMachineConfig(JSON.stringify({ backend: "opencode", model: "a" + "/a".repeat(90) + "!" })), /prompt-improver\.json/);
  assert.ok(Date.now() - t0 < 100);
  assert.throws(() => parseMachineConfig(JSON.stringify({ backend: "opencode", model: "openai/gpt-6#high#low" })), /prompt-improver\.json/);
  assert.equal(parseMachineConfig(JSON.stringify({ backend: "opencode", model: "openai/gpt-6#high" })).model, "openai/gpt-6#high");
});

test("parseMachineConfig validates model per backend and key order", () => {
  assert.deepEqual(parseMachineConfig('{"model":"gpt-5","backend":"codex","replace":"confirm"}'), {
    backend: "codex", model: "gpt-5", replace: "confirm", history: 50,
  });
  assert.deepEqual(parseMachineConfig('{"model":"claude-sonnet-5-5","backend":"claude"}'), {
    backend: "claude", model: "claude-sonnet-5-5", replace: "auto", history: 50,
  });
  assert.deepEqual(parseMachineConfig('{"backend":"opencode","model":"ollama/llama3"}'), {
    backend: "opencode", model: "ollama/llama3", replace: "auto", history: 50,
  });
  for (const bad of [
    '{"backend":"codex","model":"openai/gpt-5"}',
    '{"backend":"codex","model":"gpt-5#fast"}',
    '{"backend":"claude","model":"anthropic/claude-sonnet-5-5"}',
    '{"backend":"claude","model":"claude#fast"}',
    '{"backend":"opencode","model":"gpt-5"}',
    '{"backend":"opencode","model":"/nope"}',
    '{"backend":"opencode","model":"bad provider/x"}',
    '{"backend":"opencode","model":5}',
    '{"backend":"opencode","model":"   "}',
    '{"model":"gpt-5"}',
    `{"backend":"codex","model":"${"a".repeat(201)}"}`,
  ]) {
    assert.throws(() => parseMachineConfig(bad), /prompt-improver\.json/, bad);
  }
});

test("modelLabel formats backends", () => {
  assert.equal(modelLabel({ backend: "codex", model: "" }), "Codex (ChatGPT)");
  assert.equal(modelLabel({ backend: "codex", model: "gpt-5" }), "Codex (ChatGPT) · gpt-5");
  assert.equal(modelLabel({ backend: "claude", model: "claude-sonnet-5-5" }), "Claude · claude-sonnet-5-5");
  assert.equal(modelLabel({ backend: "opencode", model: "google-vertex/gemini-4-neon" }), "google-vertex/gemini-4-neon");
});

test("codexCommand adds -m before -- only when model is set", () => {
  const base = codexCommand({ message: "hi", instructions: "inst" });
  assert.deepEqual(base.args.slice(-3), ["--json", "--", "hi"]);
  const withModel = codexCommand({ message: "hi", instructions: "inst", model: "gpt-5" });
  assert.deepEqual(withModel.args.slice(-5), ["--json", "-m", "gpt-5", "--", "hi"]);
  const empty = codexCommand({ message: "hi", instructions: "inst", model: "" });
  assert.deepEqual(empty, base);
});

test("opencodeEnv is shared and opencodeCommand keeps google-vertex argv identical", () => {
  const env = opencodeEnv({
    rewriterDir: "/tmp/re", dataDir: "/tmp/d", db: ":memory:",
    env: { GOOGLE_CLOUD_PROJECT: "p", GOOGLE_VERTEX_LOCATION: "global" },
  });
  const cmd = opencodeCommand({
    rewriterDir: "/tmp/re", dataDir: "/tmp/d", model: "google-vertex/gemini-4-neon", message: "hi",
    env: { GOOGLE_CLOUD_PROJECT: "p", GOOGLE_VERTEX_LOCATION: "global" },
  });
  assert.deepEqual(cmd.args.slice(0, env.length), env);
  assert.deepEqual(cmd.args.slice(env.length), [
    "opencode", "run", "--standalone", "--agent", "prompt-rewriter", "--title", "prompt-improver",
    "-m", "google-vertex/gemini-4-neon", "--format", "json", "hi",
  ]);
  const dbFile = opencodeEnv({ rewriterDir: "/tmp/re", dataDir: "/tmp/d", db: "/tmp/d/run.db" });
  assert.ok(dbFile.includes("OPENCODE_DB=/tmp/d/run.db"));
  assert.ok(!dbFile.includes("OPENCODE_DB=:memory:"));
});

test("ollamaConfig accepts a narrow provider block and refuses bad ones", () => {
  const text = JSON.stringify({
    provider: {
      ollama: {
        npm: "@ai-sdk/openai-compatible",
        name: "Ollama",
        options: { baseURL: "http://127.0.0.1:11434/v1", timeout: 600000 },
        models: { "llama3": { name: "llama3" }, "qwen": { name: "qwen" } },
      },
      other: { keep: true },
    },
  });
  const got = ollamaConfig(text, "llama3");
  assert.equal(got.baseURL, "http://127.0.0.1:11434/v1");
  const content = JSON.parse(got.content);
  assert.deepEqual(Object.keys(content.provider), ["ollama"]);
  assert.deepEqual(Object.keys(content.provider.ollama.models), ["llama3"]);
  assert.deepEqual(content.provider.ollama.options, { baseURL: "http://127.0.0.1:11434/v1" });
  assert.equal(content.provider.ollama.npm, "@ai-sdk/openai-compatible");
  assert.equal("timeout" in content.provider.ollama.options, false);
  assert.equal(ollamaConfig(text, "missing"), null);
  assert.equal(ollamaConfig(text.replace("@ai-sdk/openai-compatible", "other"), "llama3"), null);
  assert.equal(ollamaConfig(text.replace("http://127.0.0.1:11434/v1", "ftp://127.0.0.1:11434/v1"), "llama3"), null);
  assert.equal(ollamaConfig(text.replace("http://127.0.0.1:11434/v1", "http://user@127.0.0.1:11434/v1"), "llama3"), null);
  assert.equal(ollamaConfig("{not json", "llama3"), null);
});

test("ollamaConfig keeps only safe model fields and rejects __proto__", () => {
  const text = JSON.stringify({
    provider: {
      ollama: {
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "http://127.0.0.1:11434/v1" },
        models: {
          "llama3": {
            id: "llama3",
            name: "Llama 3",
            limit: { context: 8192, input: 8192, output: 2048, junk: "x", bad: Infinity },
            options: { temperature: 0 },
            headers: { Authorization: "Bearer secret" },
            provider: { npm: "evil" },
          },
        },
      },
    },
  });
  const got = ollamaConfig(text, "llama3");
  const entry = JSON.parse(got.content).provider.ollama.models.llama3;
  assert.deepEqual(entry, { id: "llama3", name: "Llama 3", limit: { context: 8192, input: 8192, output: 2048 } });
  assert.equal("options" in entry, false);
  assert.equal("headers" in entry, false);
  assert.equal("provider" in entry, false);
  assert.equal(ollamaConfig(text, "__proto__"), null);
});

test("claudeCommand builds the env-sanitized argv", () => {
  const { command, args } = claudeCommand({ message: "hello", instructions: "be strict", model: "claude-sonnet-5-5" });
  assert.equal(command, "env");
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"]) {
    assert.ok(args.some((a, i) => a === "-u" && args[i + 1] === name), name);
  }
  const bin = args.indexOf("claude");
  assert.ok(bin > 0);
  assert.equal(args[bin - 1], "MAX_THINKING_TOKENS=0");
  assert.deepEqual(args.slice(bin + 1, bin + 4), ["-p", "--safe-mode", "--tools"]);
  assert.equal(args[bin + 4], "");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(args.includes("--disable-slash-commands"));
  assert.ok(args.includes("--no-session-persistence"));
  assert.ok(args.includes("--no-chrome"));
  assert.deepEqual(args.slice(args.indexOf("--permission-prompts"), args.indexOf("--permission-prompts") + 2), ["--permission-prompts", "none"]);
  assert.deepEqual(args.slice(args.indexOf("--effort"), args.indexOf("--effort") + 2), ["--effort", "low"]);
  assert.deepEqual(args.slice(args.indexOf("--output-format"), args.indexOf("--output-format") + 2), ["--output-format", "json"]);
  assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2), ["--model", "claude-sonnet-5-5"]);
  assert.deepEqual(args.slice(args.indexOf("--system-prompt"), args.indexOf("--system-prompt") + 2), ["--system-prompt", "be strict"]);
  assert.deepEqual(args.slice(-2), ["--", "hello"]);
  assert.ok(!args.includes("--bare"));
});

test("claudeLoginStatusCommand and claudeLoginStatusOk", () => {
  const cmd = claudeLoginStatusCommand({ bin: "/opt/claude" });
  assert.equal(cmd.command, "env");
  assert.equal(cmd.args.at(-4), "/opt/claude");
  assert.deepEqual(cmd.args.slice(-3), ["auth", "status", "--json"]);
  const ok = { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "x@y.com" }) };
  assert.equal(claudeLoginStatusOk(ok), true);
  for (const bad of [
    { code: 1, stdout: ok.stdout },
    { code: 0, stdout: JSON.stringify({ loggedIn: false, authMethod: "claude.ai", apiProvider: "firstParty" }) },
    { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "oauth", apiProvider: "firstParty" }) },
    { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "bedrock" }) },
    { code: 0, stdout: "not json" },
    { code: 0, stdout: "" },
    null,
  ]) {
    assert.equal(claudeLoginStatusOk(bad), false, JSON.stringify(bad));
  }
});

test("parseClaude accepts only a clean success result", () => {
  assert.equal(parseClaude(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" })), "ok");
  assert.equal(parseClaude(JSON.stringify({ type: "result", subtype: "success", is_error: false, permission_denials: [], result: "ok" })), "ok");
  for (const bad of [
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "" }),
    JSON.stringify({ type: "result", subtype: "error", is_error: false, result: "ok" }),
    JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "ok" }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, permission_denials: [{}], result: "ok" }),
    JSON.stringify({ type: "other", subtype: "success", is_error: false, result: "ok" }),
    "not json",
    "",
    null,
  ]) {
    assert.throws(() => parseClaude(bad), /claude error:/);
  }
});

test("normalizePastedText rebuilds split Claude pasted-text labels", () => {
  assert.equal(normalizePastedText("see [Past ed text #1 +6 li\nnes] now"), "see [Pasted text #1 +6 lines] now");
  assert.equal(normalizePastedText("[Pasted text #1 2 +3 4 li ne]"), "[Pasted text #12 +34 line]");
  assert.equal(normalizePastedText("plain text"), "plain text");
  assert.equal(normalizePastedText("[Image #1] [Pasted text #2]"), "[Image #1] [Pasted text #2]");
});

test("pastedTextLabels returns canonical labels in order and keeps duplicates", () => {
  const text = "a [Pasted text #1 +6 lines] b [Past\ned text #2] c [Pasted text #1 +6 lines]";
  assert.deepEqual(pastedTextLabels(text), ["[Pasted text #1 +6 lines]", "[Pasted text #2]", "[Pasted text #1 +6 lines]"]);
  assert.deepEqual(pastedTextLabels("no labels"), []);
});

test("pasteLabelProblem allows Claude pasted text and refuses other cases", () => {
  assert.equal(pasteLabelProblem("claude", "fix [Pasted text #1 +6 lines] please"), null);
  assert.equal(pasteLabelProblem("codex", "fix [Pasted text #1] please"), "The draft has pasted content, which only works with Claude Code pasted text; nothing was sent.");
  assert.equal(pasteLabelProblem("opencode", "fix [Pasted text #1] please"), "The draft has pasted content, which only works with Claude Code pasted text; nothing was sent.");
  assert.equal(pasteLabelProblem("claude", "look [Image #1]"), "The draft has an image or another attachment, which would be lost in a rewrite; nothing was sent.");
  assert.equal(pasteLabelProblem("claude", "see [Pasted text #1] and [PDF 1]"), "The draft has an image or another attachment, which would be lost in a rewrite; nothing was sent.");
  assert.equal(pasteLabelProblem("claude", "see [Truncated text #1 +20 lines]"), "The draft has an image or another attachment, which would be lost in a rewrite; nothing was sent.");
  assert.equal(pasteLabelProblem("claude", "[Pasted text #1 +6 lines]"), "The draft is only pasted text, so there is nothing to rewrite; nothing was sent.");
  assert.equal(pasteLabelProblem("claude", "  [Pasted text #1] \n [Pasted text #2]  "), "The draft is only pasted text, so there is nothing to rewrite; nothing was sent.");
  assert.equal(pasteLabelProblem("claude", "plain text"), null);
});

test("rewriteWarnings report missing/extra pasted-text labels first and do not double-report them", () => {
  const label = "[Pasted text #1 +6 lines]";
  const missing = rewriteWarnings({ redactedDraft: `fix ${label} now`, redactedAgents: "", prompt: "fix now" });
  assert.equal(missing[0], `Pasted text missing from the rewrite: ${label}.`);
  assert.ok(!missing.some((w) => w.startsWith("Not in the rewrite:")));

  const extra = rewriteWarnings({ redactedDraft: "fix now", redactedAgents: "", prompt: `fix ${label} now` });
  assert.equal(extra[0], `Pasted text added or repeated by the rewrite: ${label}.`);
  assert.ok(!extra.some((w) => w.startsWith("Added by the rewrite:")));

  const dup = rewriteWarnings({ redactedDraft: `fix ${label} now`, redactedAgents: "", prompt: `fix ${label} ${label} now` });
  assert.equal(dup[0], `Pasted text added or repeated by the rewrite: ${label}.`);

  const kept = rewriteWarnings({ redactedDraft: `fix ${label} now`, redactedAgents: "", prompt: `fix ${label} now` });
  assert.ok(!kept.some((w) => w.includes("Pasted text missing")));
  assert.ok(!kept.some((w) => w.includes("Pasted text added or repeated")));
});

test("normalizePastedText is linear on malformed long input", () => {
  for (const input of ["[Pasted text #" + "1 ".repeat(50000), "[ ".repeat(50000)]) {
    const t0 = Date.now();
    normalizePastedText(input);
    assert.ok(Date.now() - t0 < 1000, `too slow for length ${input.length}`);
  }
});
