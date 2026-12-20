import { test } from "node:test";
import assert from "node:assert/strict";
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

// ---------------------------------------------------------------------------
// agentKind
// ---------------------------------------------------------------------------

test("agentKind maps claude/claude-code to claude and codex to codex", () => {
  assert.equal(agentKind("claude"), "claude");
  assert.equal(agentKind("claude-code"), "claude");
  assert.equal(agentKind("codex"), "codex");
  assert.equal(agentKind("cursor"), null);
  assert.equal(agentKind(undefined), null);
});

// ---------------------------------------------------------------------------
// extractDraft
// ---------------------------------------------------------------------------

test("extractDraft returns text and lines for a Claude single-line draft", () => {
  const draft = extractDraft("claude", claude("❯ glass draft"));
  assert.deepEqual(draft, { text: "glass draft", lines: 1 });
});

test("extractDraft returns text and lines for a Claude multi-line draft", () => {
  const draft = extractDraft("claude", claude("❯ glass draft", "  another line"));
  assert.deepEqual(draft, { text: "glass draft another line", lines: 2 });
});

test("extractDraft accepts the claude-code alias", () => {
  const draft = extractDraft("claude-code", claude("❯ glass draft"));
  assert.deepEqual(draft, { text: "glass draft", lines: 1 });
});

test("extractDraft rejects empty and Try placeholder composers", () => {
  assert.equal(extractDraft("claude", claude("❯ ")), null);
  assert.equal(extractDraft("claude", claude('❯ Try "fix lint errors"')), null);
});

test("extractDraft supports a named-rule Claude composer", () => {
  const named = screen("───── Panel ─", "❯ glass draft", "  another line", "───────────────────",
    "  Opus 5.5 v2.1.308 /tmp/probe $0.00",
    "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 2 agents",
  );
  const draft = extractDraft("claude", named);
  assert.deepEqual(draft, { text: "glass draft another line", lines: 2 });
});

test("extractDraft returns a Codex draft", () => {
  const draft = extractDraft("codex", codex("› glass draft", "  another line"));
  assert.deepEqual(draft, { text: "glass draft another line", lines: 2 });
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

test("clearKeys returns ctrl-e, ctrl-u, backspace repeated lines+1 times", () => {
  assert.deepEqual(clearKeys("claude", 1), ["ctrl-e", "ctrl-u", "backspace", "ctrl-e", "ctrl-u", "backspace"]);
  assert.deepEqual(clearKeys("codex", 0), ["ctrl-e", "ctrl-u", "backspace"]);
  for (const keys of [clearKeys("claude", 0), clearKeys("codex", 2)]) {
    for (const key of keys) {
      assert.ok(!["enter", "escape", "ctrl-c", "ctrl-d"].includes(key));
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
  const result = opencodeCommand({ rewriterDir: "/tmp/re", model: "gpt-5", message: "hi" });
  assert.equal(result.command, "env");
  assert.deepEqual(result.args, [
    "-u", "OPENCODE_CONFIG",
    "-u", "OPENCODE_CONFIG_DIR",
    "-u", "OPENCODE_CONFIG_CONTENT",
    "XDG_CONFIG_HOME=/tmp/re/.xdg",
    "OPENCODE_DISABLE_CLAUDE_CODE=1",
    "OPENCODE_DISABLE_PROJECT_CONFIG=1",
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
    rewriterDir: "/tmp/re", model: "m", message: "hi",
    env: { GOOGLE_CLOUD_PROJECT: "p", GOOGLE_VERTEX_LOCATION: " global ", EMPTY: "", "bad name": "x" },
  });
  const i = args.indexOf("OPENCODE_DISABLE_PROJECT_CONFIG=1");
  assert.deepEqual(args.slice(i + 1, args.indexOf("opencode")), [
    "GOOGLE_CLOUD_PROJECT=p",
    "GOOGLE_VERTEX_LOCATION=global",
  ]);
  assert.ok(!args.some((a) => a.startsWith("EMPTY=") || a.startsWith("bad name")));
});

test("opencodeCommand without env gives the plain argv", () => {
  const a = opencodeCommand({ rewriterDir: "/tmp/re", model: "m", message: "hi" });
  const b = opencodeCommand({ rewriterDir: "/tmp/re", model: "m", message: "hi", env: {} });
  assert.deepEqual(a, b);
  assert.equal(a.args[a.args.indexOf("OPENCODE_DISABLE_PROJECT_CONFIG=1") + 1], "opencode");
});
