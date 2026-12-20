// Prompt improver: rewrites the draft in the focused Claude Code or Codex composer
// into a clear English prompt with opencode, shows a preview, and on Enter puts it
// back into that composer without submitting. Esc leaves the draft untouched.
// Pure logic lives in improver.js; this file is the overlay and the host calls.
// The draft, AGENTS.md and the rewrite are never logged or written to a file.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  theme, exec, hc, run, appHome, checking, focused, agents, readTextFile, closeOverlay, props,
} from "herdr";
import {
  agentKind, extractDraft, createRedactor, buildMessage, parseOpencode, parseRewrite,
  missingLiterals, missingPlaceholders, clearKeys, opencodeCommand,
} from "./improver.js";

const DEFAULTS = {
  model: "google-vertex/gemini-4-neon",
  timeout_ms: 45000,
  max_draft_chars: 8000,
  agents_md_chars: 4000,
  vertex_project: "",
  vertex_location: "",
};

// The mod's own folder, so settings and rewriter/ never come from another install.
function ownDir() {
  const url = import.meta.url;
  if (typeof url === "string" && url.startsWith("file://")) {
    try {
      const clean = decodeURIComponent(url.slice(7).split(/[?#]/)[0]);
      const slash = clean.lastIndexOf("/");
      if (slash > 0) return clean.slice(0, slash);
    } catch {}
  }
  return `${appHome()}/mods/prompt-improver`;
}

async function loadSettings(dir) {
  const out = { ...DEFAULTS };
  try {
    const manifest = JSON.parse((await readTextFile(`${dir}/mod.json`)) ?? "{}");
    const s = manifest?.settings ?? {};
    if (typeof s.model === "string" && s.model.trim()) out.model = s.model.trim();
    for (const k of ["vertex_project", "vertex_location"]) {
      if (typeof s[k] === "string") out[k] = s[k].trim();
    }
    for (const k of ["timeout_ms", "max_draft_chars", "agents_md_chars"]) {
      if (Number.isFinite(s[k]) && s[k] > 0) out[k] = s[k];
    }
  } catch {}
  return out;
}

const baseName = (p) => (p ?? "").split("/").filter(Boolean).pop() ?? "";

// A terminal id with a machine prefix ("ax42/t1") is remote.
const isRemote = (terminal, ...info) => terminal.includes("/") || info.some((i) => Boolean(i?.machine));

const readScreen = (terminal) => hc(["read", terminal, "--json", "--lines", "0"]);

export default class PromptImprover extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.phase = "checking"; // checking | rewriting | preview | error | inserting
    this.message = "";
    this.model = DEFAULTS.model;
    this.result = null; // { prompt, changes, warnings }
    this.target = null; // { terminal, kind, draft }
    this.closed = false;
    if (checking()) return;
    this.handle.focus();
    cx.timer.after(300, () => this.handle.focus());
    cx.spawn((cx) => this.start(cx));
  }

  fail(cx, message) {
    if (this.closed) return;
    this.phase = "error";
    this.message = message;
    cx.notify();
  }

  dismiss() {
    this.closed = true;
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  async start(cx) {
    const dir = ownDir();
    const settings = await loadSettings(dir);
    this.model = settings.model;
    if (this.closed) return;

    const f = focused();
    const terminal = f?.agent ?? f?.terminal ?? null;
    if (!terminal) return this.fail(cx, "No terminal is focused.");
    const agent = agents().find((a) => a.address === terminal);
    if (isRemote(terminal, f, agent)) return this.fail(cx, "Prompt improver works on local agents only.");
    const kind = agentKind(agent?.app) ?? agentKind(agent?.program?.key);
    if (!kind) return this.fail(cx, "The focused terminal is not running Claude Code or Codex.");

    const screen = await readScreen(terminal).catch(() => null);
    if (this.closed) return;
    const draft = extractDraft(kind, screen);
    if (!draft) return this.fail(cx, "No draft found in the composer.");
    this.target = { terminal, kind, draft };

    // Context: the repo name and AGENTS.md, nothing else.
    const cwd = f?.cwd ?? agent?.cwd ?? null;
    let repo = baseName(cwd);
    let agentsMd = null;
    if (cwd) {
      const top = await exec("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 5000 }).catch(() => null);
      const root = top?.code === 0 ? top.stdout.trim() : "";
      if (root) {
        repo = baseName(root);
        agentsMd = await readTextFile(`${root}/AGENTS.md`).catch(() => null);
      }
    }
    if (this.closed) return;

    const redactor = createRedactor();
    const redactedDraft = redactor.redact(draft.text);
    let message;
    try {
      message = buildMessage(
        { repo, agentsMd: agentsMd == null ? null : redactor.redact(agentsMd), draft: redactedDraft },
        { agentsMdChars: settings.agents_md_chars, maxDraftChars: settings.max_draft_chars },
      );
    } catch (e) {
      return this.fail(cx, String(e?.message ?? e));
    }
    this.redactor = redactor;

    this.phase = "rewriting";
    cx.notify();
    const { command, args } = opencodeCommand({
      rewriterDir: `${dir}/rewriter`,
      model: settings.model,
      message,
      // The private opencode config hides the user's provider block; empty means the inherited env applies.
      env: { GOOGLE_CLOUD_PROJECT: settings.vertex_project, GOOGLE_VERTEX_LOCATION: settings.vertex_location },
    });
    let r;
    try {
      r = await exec(command, args, { timeout: settings.timeout_ms });
    } catch {
      return this.fail(cx, "Could not start opencode.");
    }
    if (this.closed) return;
    if (r.code !== 0) return this.fail(cx, `opencode failed (exit ${r.code}, timeout ${settings.timeout_ms} ms). Check that opencode run -m ${settings.model} works in a shell, and set vertex_project and vertex_location in mod.json for Vertex models.`);
    let parsed;
    try {
      parsed = parseRewrite(parseOpencode(r.stdout), draft.text.length);
    } catch (e) {
      return this.fail(cx, `The model's answer could not be used: ${String(e?.message ?? e).split(":")[0]}.`);
    }

    const warnings = [];
    if (redactor.count() > 0) warnings.push(`${redactor.count()} secret(s) were hidden from the model and will be restored on insert.`);
    const lostPlaceholders = missingPlaceholders(redactedDraft, parsed.prompt);
    if (lostPlaceholders.length) warnings.push(`Secret placeholder(s) missing from the rewrite: ${lostPlaceholders.join(", ")}.`);
    const lost = missingLiterals(draft.text, parsed.prompt);
    if (lost.length) warnings.push(`Not in the rewrite: ${lost.join(", ")}`);
    this.result = { ...parsed, warnings };
    this.phase = "preview";
    cx.notify();
  }

  // Enter: re-check the draft, focus, clear the composer, paste the rewrite, never submit.
  async insert(cx) {
    if (this.phase !== "preview" || checking()) return;
    this.phase = "inserting";
    this.message = "Inserting…";
    cx.notify();
    const { terminal, kind, draft } = this.target;

    const again = extractDraft(kind, await readScreen(terminal).catch(() => null));
    if (again?.text !== draft.text) return this.fail(cx, "The draft changed. Close this and run it again.");

    const prompt = this.redactor.restore(this.result.prompt);
    let saved;
    try {
      saved = cx.read_from_clipboard();
    } catch {
      saved = undefined;
    }
    const restoreClipboard = () => {
      try {
        cx.write_to_clipboard(saved ?? "");
      } catch {}
    };

    try {
      cx.write_to_clipboard(prompt);
      run("pane.focus", { terminal });
      // The host applies commands asynchronously: give the focus a moment to land.
      await cx.sleep(80);
      // Clear only once focus is confirmed, so a failed focus never wipes the draft.
      if (focused()?.terminal !== terminal) {
        restoreClipboard();
        return this.fail(cx, "Could not focus the agent's terminal; nothing was sent.");
      }
      for (const keys of clearKeys(kind, draft.lines)) run("terminal.send_key", { keys, terminal });
      run("terminal.paste");
      // The paste is read from the clipboard once the host handles the command.
      await cx.sleep(150);
    } catch {
      restoreClipboard();
      return this.fail(cx, "Inserting failed.");
    }
    restoreClipboard();
    this.dismiss();
  }

  render(cx) {
    const t = theme();
    const phase = this.phase;
    const body = () => {
      if (phase === "checking") return div().text_color(t.dim).child("Reading the draft…");
      if (phase === "rewriting") return div().text_color(t.muted).child(`Rewriting with ${this.model}… Esc cancels`);
      if (phase === "inserting") return div().text_color(t.muted).child(this.message);
      if (phase === "error") return div().text_color(t.foreground).child(this.message);
      const lines = this.result.prompt.split("\n");
      return v_flex().flex_1().min_h(0).gap(8)
        .child(v_flex().id("pi-prompt").flex_1().min_h(0).overflow_y_scrollbar().gap(2)
          .children(lines.map((l) => (l === "" ? div().h(8) : div().whitespace_normal().text_color(t.foreground).child(l)))))
        .when(Boolean(this.result.changes), (el) => el.child(div().flex_none().text_size(12).text_color(t.dim).child(this.result.changes)))
        .children(this.result.warnings.map((w) => div().flex_none().text_size(12).text_color(t.blocked).child(`! ${w}`)));
    };
    const footer = phase === "preview" ? "Enter insert · Esc cancel" : "Esc close";
    return v_flex().id("prompt-improver").track_focus(this.handle).w_full().h_full().min_h(0).p(16).gap(10)
      .bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        const k = e.keystroke;
        if (k === "escape") this.dismiss();
        else if (k === "enter" && phase === "preview") cx.spawn((acx) => this.insert(acx));
        else return;
        cx.stop_propagation();
      })
      .child(div().flex_none().font_semibold().text_color(t.foreground).child("Prompt improver"))
      .child(body())
      .child(h_flex().flex_none().pt(8).border_t_1().border_color(t.border).text_size(12).text_color(t.dim).child(footer));
  }
}
