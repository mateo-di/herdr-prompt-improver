// Pure helpers for the prompt-improver Herdr App mod.
// No imports: this module runs inside Herdr App's JS engine.

// ---------------------------------------------------------------------------
// Draft detection (ported from mods/rail-next/views/agent-drafts.mjs)
// ---------------------------------------------------------------------------

const DRAWN_RULE = /^\s*─{4,}\s*$/;
const NAMED_RULE = /^\s*─{4,}\s+\S[^─]*\s─\s*$/;
const CLAUDE_FOOTER = /(?:\(shift\+tab\s*$|shift\+tab to cycle|\? for shortcuts|← (?:for agents|\d+ agents))/i;
const CODEX_FOOTER = /(?:\? for shortcuts|← for agents|tab to queue message|context \d+% used|\d+% context left)/i;
const CODEX_MODEL_LINE = /^\s*(?:gpt-[\w.-]+|codex[\w.-]*|o[134](?:-[\w.-]+)?)\b.*\s·\s/i;
const CLAUDE_PROMPT_RULE = /^\s*❯(?:\s+|$)/;
const CODEX_PROMPT_RULE = /^\s*›(?:\s+|$)/;
const CODEX_PLACEHOLDERS = new Set([
  "ask codex to do anything",
  "ask a follow-up question",
  "use /skills to list available skills",
  "summarize recent commits",
  "implement {feature}",
  "explain this codebase",
  "find and fix a bug in @filename",
  "write tests for @filename",
  "improve documentation in @filename",
  "run /review on my current changes",
]);

// Returns the draft's screen lines (trimmed, non-empty), or null when the
// slice is not a composer body (no prompt line, or a non-indented line
// after the prompt).
function composerDrafts(lines, marker) {
  const prompt = lines.findLastIndex((line) => marker.test(line));
  if (prompt < 0 || lines.slice(prompt + 1).some((line) => !/^\s{2}/.test(line))) return null;
  return [lines[prompt].replace(marker, ""), ...lines.slice(prompt + 1)]
    .map((line) => line.trim())
    .filter(Boolean);
}

function claudeDraft(lines) {
  const close = lines.findLastIndex((line) => DRAWN_RULE.test(line));
  if (close < 0 || close < lines.length - 7) return null;
  if (!lines.slice(close + 1).some((line) => CLAUDE_FOOTER.test(line))) return null;
  const open = lines
    .slice(0, close)
    .findLastIndex((line) => DRAWN_RULE.test(line) || NAMED_RULE.test(line));
  if (open < 0 || !CLAUDE_PROMPT_RULE.test(lines[open + 1] ?? "")) return null;
  const draft = composerDrafts(lines.slice(open + 1, close), CLAUDE_PROMPT_RULE);
  if (!draft || draft.length === 0) return null;
  const text = draft.join(" ");
  if (/^try "[^"]+"$/i.test(text)) return null;
  return { text, lines: draft.length };
}

function codexDraft(lines) {
  const model = lines.findLastIndex((line) => CODEX_MODEL_LINE.test(line));
  const footer = lines.findLastIndex((line) => /^\s{2}/.test(line) && CODEX_FOOTER.test(line));
  const end = model >= lines.length - 3 ? model : footer;
  if (end < 0 || end < lines.length - 3) return null;
  const draft = composerDrafts(lines.slice(0, end), CODEX_PROMPT_RULE);
  if (!draft || draft.length === 0) return null;
  const text = draft.join(" ");
  if (CODEX_PLACEHOLDERS.has(text.toLowerCase())) return null;
  return { text, lines: draft.length };
}

export function agentKind(app) {
  if (app === "claude" || app === "claude-code") return "claude";
  if (app === "codex") return "codex";
  return null;
}

export function extractDraft(kind, result) {
  if (result?.code !== 0) return null;
  let screen;
  try {
    screen = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  if (screen?.how !== "screen" || screen.complete !== true || typeof screen.text !== "string") return null;
  const rows = screen.text.split(/\r?\n/);
  const lines = rows.filter((line) => line.trim()).slice(-45);
  const k = agentKind(kind);
  if (!k) return null;
  const draft = k === "claude" ? claudeDraft(lines) : codexDraft(lines);
  if (!draft || draft.text === "") return null;
  return draft;
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

// Each pattern: regex source, index of the secret inside the match
// (group number), and the minimum secret length.
const SECRET_PATTERNS = [
  {
    re: /-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE KEY-----[\s\S]*?-----END\s+(?:[A-Z0-9]+\s+)*PRIVATE KEY-----/,
    group: -1,
    minLen: 0,
    flags: "",
  },
  { re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/, group: -1, minLen: 0, flags: "" },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}/, group: -1, minLen: 0, flags: "" },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}/, group: -1, minLen: 0, flags: "" },
  { re: /\bxox[abprs]-[A-Za-z0-9-]+/, group: -1, minLen: 0, flags: "" },
  { re: /\bAIza[0-9A-Za-z_-]{35,}\b/, group: -1, minLen: 0, flags: "" },
  { re: /\bya29\.[A-Za-z0-9_-]+/, group: -1, minLen: 0, flags: "" },
  { re: /sk-(?:ant-)?[A-Za-z0-9_-]{20,}/, group: -1, minLen: 0, flags: "" },
  {
    re: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
    group: -1,
    minLen: 0,
    flags: "",
  },
  { re: /\bBearer[ \t]+([A-Za-z0-9_.\-]{20,})/, group: 1, minLen: 0, flags: "" },
  { re: /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+):([^@\s/]+)(?=@)/, group: 2, minLen: 0, flags: "" },
  {
    re: /(^|[^A-Za-z0-9_])(password|passwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=]\s*(["']?)([^ \t\n\r"']+)/,
    group: 4,
    minLen: 6,
    flags: "i",
  },
];

export function createRedactor() {
  const secretValues = [];
  const indexBySecret = new Map();

  function placeholderFor(secret) {
    let n = indexBySecret.get(secret);
    if (n === undefined) {
      n = secretValues.length + 1;
      indexBySecret.set(secret, n);
      secretValues.push(secret);
    }
    return `[[SECRET_${n}]]`;
  }

  function findMatches(text) {
    const found = [];
    for (const p of SECRET_PATTERNS) {
      const re = new RegExp(p.re.source, (p.flags || "") + "g");
      let m;
      while ((m = re.exec(text)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex += 1;
          continue;
        }
        let secret;
        let relStart;
        if (p.group < 0) {
          secret = m[0];
          relStart = 0;
        } else {
          secret = m[p.group];
          if (typeof secret !== "string") continue;
          relStart = m[0].length - secret.length;
        }
        if (secret.length < (p.minLen || 0)) continue;
        found.push({ start: m.index + relStart, end: m.index + relStart + secret.length, secret });
      }
    }
    found.sort((a, b) => a.start - b.start || a.end - b.end);
    const kept = [];
    let lastEnd = -1;
    for (const m of found) {
      if (m.start >= lastEnd) {
        kept.push(m);
        lastEnd = m.end;
      }
    }
    return kept;
  }

  function redact(text) {
    if (typeof text !== "string") return text;
    const matches = findMatches(text);
    if (matches.length === 0) return text;
    let out = "";
    let pos = 0;
    for (const m of matches) {
      out += text.slice(pos, m.start);
      out += placeholderFor(m.secret);
      pos = m.end;
    }
    out += text.slice(pos);
    return out;
  }

  function restore(text) {
    if (typeof text !== "string") return text;
    return text.replace(/\[\[SECRET_(\d+)\]\]/g, (full, n) => {
      const idx = Number(n);
      if (idx >= 1 && idx <= secretValues.length) return secretValues[idx - 1];
      return full;
    });
  }

  function count() {
    return secretValues.length;
  }

  function placeholders() {
    return secretValues.map((_, i) => `[[SECRET_${i + 1}]]`);
  }

  return { redact, restore, count, placeholders };
}

// ---------------------------------------------------------------------------
// buildMessage
// ---------------------------------------------------------------------------

export function buildMessage({ repo, agentsMd, draft }, { agentsMdChars = 4000, maxDraftChars = 8000 } = {}) {
  if (typeof draft !== "string") throw new TypeError("draft must be a string");
  if (draft.length > maxDraftChars) {
    throw new Error(`draft too long: ${draft.length} > ${maxDraftChars}`);
  }
  const excerpt = typeof agentsMd === "string" ? agentsMd.slice(0, agentsMdChars) : "";
  const repoName = typeof repo === "string" ? repo : "";
  return `<repo>${repoName}</repo>\n<agents_md>${excerpt}</agents_md>\n<draft>${draft}</draft>`;
}

// ---------------------------------------------------------------------------
// sanitize
// ---------------------------------------------------------------------------

export function sanitize(raw) {
  if (typeof raw !== "string") return "";
  let s = raw;
  s = s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  s = s.replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, "");
  s = s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  s = s.replace(/\x1b[ -/]*[@-~]/g, "");
  s = s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
  // bidi overrides and zero-width characters can hide or reorder text in the preview
  s = s.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, "");
  return s.trim();
}

// ---------------------------------------------------------------------------
// parseRewrite
// ---------------------------------------------------------------------------

function stripCodeFence(text) {
  const m = /^```[^\n]*\n([\s\S]*)\n```[ \t]*$/.exec(text);
  if (m) return m[1];
  return text;
}

export function parseRewrite(raw, draftLength) {
  let text = sanitize(raw);
  text = stripCodeFence(text);
  const openIdx = text.indexOf("<rewritten_prompt>");
  if (openIdx < 0) throw new Error("malformed: missing <rewritten_prompt> tag");
  const closeIdx = text.indexOf("</rewritten_prompt>");
  if (closeIdx < openIdx) throw new Error("malformed: missing </rewritten_prompt> tag");
  const prompt = text.slice(openIdx + "<rewritten_prompt>".length, closeIdx).trim();
  if (prompt === "") throw new Error("malformed: <rewritten_prompt> is empty");
  let changes = "";
  const chOpen = text.indexOf("<changes>");
  if (chOpen >= 0) {
    const chClose = text.indexOf("</changes>");
    if (chClose > chOpen) changes = text.slice(chOpen + "<changes>".length, chClose).trim();
  }
  const maxLen = Math.max(4 * draftLength, 4000);
  if (prompt.length > maxLen) throw new Error(`too long: prompt is ${prompt.length} characters (max ${maxLen})`);
  return { prompt, changes };
}

// ---------------------------------------------------------------------------
// parseOpencode
// ---------------------------------------------------------------------------

export function parseOpencode(stdout) {
  let text = "";
  if (typeof stdout !== "string") return text;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev?.type === "text" && typeof ev.part?.text === "string") text = ev.part.text;
  }
  return text;
}

// ---------------------------------------------------------------------------
// missingLiterals / missingPlaceholders
// ---------------------------------------------------------------------------

// A whitespace token counts as a literal when it is a path/URL, a file with
// a file extension, a --flag, an @mention, a leading /command, a host:port,
// a version-like number, or an ALLCAPS error code.
function isLiteralToken(tok) {
  return (
    tok.includes("/") ||
    (/^[A-Za-z0-9._-]+$/.test(tok) && /\.[A-Za-z][A-Za-z0-9]*$/.test(tok)) ||
    /^--/.test(tok) ||
    /^@/.test(tok) ||
    /^\/(?!\/)/.test(tok) ||
    /^[^\s:]+:\d+$/.test(tok) ||
    /^\d+\.\d+\.\d+$/.test(tok) ||
    /^v\d+$/.test(tok) ||
    /^[A-Z]{5,}$/.test(tok)
  );
}

// Sentence punctuation around a token is not part of the literal.
function stripTokenPunct(tok) {
  let s = tok;
  while (s.length > 0 && "([\"¿¡".includes(s[0])) s = s.slice(1);
  while (s.length > 0 && ")]}\".,;:!?".includes(s[s.length - 1])) s = s.slice(0, -1);
  return s;
}

export function missingLiterals(draft, output) {
  if (typeof draft !== "string" || typeof output !== "string") return [];
  const found = [];
  const seen = new Set();
  const add = (pos, text) => {
    if (typeof text !== "string" || text === "") return;
    if (seen.has(text)) return;
    seen.add(text);
    found.push({ pos, text });
  };

  // backticked spans (the content between the backticks)
  const reBt = /`([^`]+)`/g;
  let m;
  while ((m = reBt.exec(draft)) !== null) add(m.index, m[1]);

  // whitespace tokens
  let pos = 0;
  for (const tok of draft.split(/(\s+)/)) {
    if (tok !== "" && !tok.startsWith("`") && !tok.endsWith("`")) {
      const bare = stripTokenPunct(tok);
      if (isLiteralToken(bare)) add(pos, bare);
    }
    pos += tok.length;
  }

  found.sort((a, b) => a.pos - b.pos || (a.text < b.text ? -1 : 1));
  return found.filter((f) => !output.includes(f.text)).map((f) => f.text);
}

export function missingPlaceholders(input, output) {
  if (typeof input !== "string" || typeof output !== "string") return [];
  const found = [];
  const seen = new Set();
  const re = /\[\[SECRET_(\d+)\]\]/g;
  let m;
  while ((m = re.exec(input)) !== null) {
    const token = m[0];
    if (seen.has(token)) continue;
    seen.add(token);
    if (!output.includes(token)) found.push(token);
  }
  return found;
}

// ---------------------------------------------------------------------------
// clearKeys
// ---------------------------------------------------------------------------

export function clearKeys(kind, lines) {
  if (kind !== "claude" && kind !== "codex") throw new Error(`unknown agent kind: ${kind}`);
  const keys = [];
  for (let i = 0; i < lines + 1; i++) {
    keys.push("ctrl-e", "ctrl-u", "backspace");
  }
  return keys;
}

// ---------------------------------------------------------------------------
// opencodeCommand
// ---------------------------------------------------------------------------

export function opencodeCommand({ rewriterDir, model, message, env: extra = {} }) {
  const env = [
    "-u", "OPENCODE_CONFIG",
    "-u", "OPENCODE_CONFIG_DIR",
    "-u", "OPENCODE_CONFIG_CONTENT",
    `XDG_CONFIG_HOME=${rewriterDir}/.xdg`,
    "OPENCODE_DISABLE_CLAUDE_CODE=1",
    "OPENCODE_DISABLE_PROJECT_CONFIG=1",
  ];
  // GNU env stops option parsing at the first NAME=VALUE, so these follow the -u pairs.
  for (const [name, value] of Object.entries(extra ?? {})) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || typeof value !== "string" || value.trim() === "") continue;
    env.push(`${name}=${value.trim()}`);
  }
  const args = env.concat([
    "opencode",
    "run",
    "--standalone",
    "--agent", "prompt-rewriter",
    "--title", "prompt-improver",
    "-m", model,
    "--format", "json",
    message,
  ]);
  return { command: "env", args };
}
