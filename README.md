# herdr-prompt-improver

A Herdr App overlay mod. It reads the draft in the focused Claude Code, Codex or OpenCode composer, rewrites it into a clear English prompt, and shows a preview. The backend and model are a per-machine choice (`opencode`, `codex` or `claude`), with a small model picker in the Prompts panel. Enter puts the rewrite into the same composer without submitting it. Esc cancels and leaves the draft untouched.

## Install

Symlink `mods/prompt-improver` into `~/.config/herdr-app/mods/`, or get it through herdr-glass. Herdr App hot-loads a mod folder as soon as `main.js` appears, and a mod loaded before its `mod.json` is given its own block in the live layout. So copy `mod.json` first, or copy the folder elsewhere and move it into `mods/` in one step. Then bind it in `~/.config/herdr-app/keys.json`:

```json
"ctrl-space shift-r": "mod.open:prompt-improver"
```

## Requirements

- `opencode` on PATH. Default backend: opencode with the model from `mod.json` unless a machine model is set.
- Vertex models (`google-vertex/...`) need `vertex_project` and `vertex_location`, set in `mod.json`, falling back to opencode's google-vertex provider options in `~/.config/opencode/opencode.json`, or present in Herdr App's environment (`GOOGLE_CLOUD_PROJECT`, `GOOGLE_VERTEX_LOCATION`).
- Other opencode providers can use an API key already stored in opencode's login store; the key is copied into the private temp dir for the run and deleted after. OAuth logins are not copied (for OpenAI, use the `codex` backend).
- Local Ollama: set an `ollama/...` model and a `provider.ollama` block in `~/.config/opencode/opencode.json` (`npm "@ai-sdk/openai-compatible"`, `options.baseURL`, and the model entry). The server must be answering before the run.
- `codex` backend (opt-in per machine): the `codex` CLI on PATH signed in with a ChatGPT subscription. No API key is used, and `~/.config/opencode/opencode.json` is not read.
- `claude` backend (opt-in per machine): the `claude` CLI on PATH signed in with a Claude subscription.
- Herdr App with local Claude Code, Codex or OpenCode agents.

## Settings

In `mods/prompt-improver/mod.json`, under `settings`:

- `model`: default opencode model id when no machine model is set (default `google-vertex/gemini-4-neon`)
- `timeout_ms`: how long to wait for the rewrite (default 120000)
- `max_draft_chars`: longer drafts are refused, not truncated (default 8000)
- `opencode`: the opencode command name or an absolute path (default `opencode`). A mise shim is resolved to the real binary automatically, because the private config dir hides mise's own config from the shim; for other version-manager shims, set the absolute path
- `vertex_project`, `vertex_location`: passed to opencode as `GOOGLE_CLOUD_PROJECT` and `GOOGLE_VERTEX_LOCATION`; an empty value falls back to `provider["google-vertex"].options.project` / `.location` in `~/.config/opencode/opencode.json`, and then to the inherited environment (default empty)
- `agents_md_chars`: how much of the repo's `AGENTS.md` is sent (default 4000)

### Per-machine config (opt-in)

Create `~/.config/herdr-app/prompt-improver.json` (in `appHome()`, outside the linked mod files). Missing file means `{"backend":"opencode","replace":"auto","history":50}`. `model` is optional; when set it overrides the model for that backend.

```json
{ "backend": "opencode", "model": "google-vertex/gemini-4-neon" }
```

```json
{ "backend": "opencode", "model": "openrouter/deepseek/deepseek-v4.1-flash" }
```

```json
{ "backend": "claude", "model": "claude-sonnet-5-5" }
```

```json
{ "backend": "codex" }
```

- `backend`: `opencode`, `claude` or `codex`. `replace`: `"auto"` (replace in the background when safe) or `"confirm"` (wait as Ready until Review). `history`: integer 0..500 jobs kept on disk; 0 keeps them in memory only.
- `model`: opencode uses `provider/model` (optional `#variant`). `codex` and `claude` use a model name (no `/`, no `#`); absent means the backend's own default (`claude` defaults to `claude-sonnet-5-5`).
- Unknown keys, wrong types, invalid model/backend combinations and malformed JSON fail closed with an overlay error.
- The Prompts panel has a model picker that writes this file (keeps other keys). The next job re-reads it.
- No automatic fallback: if a backend fails, the overlay shows the error. Remove the file or set `backend` to `opencode` to go back.

#### Codex

- codex runs as `codex exec` with user config ignored, ephemeral sessions, no subagents, read-only sandbox, web search disabled, project docs disabled, and shell, apps, browser, computer-use, plugins, hooks and image-generation features disabled. API/identity env vars (including `OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN` and workload/identity token vars) are unset, and `forced_login_method="chatgpt"` forces the ChatGPT subscription login.
- Before exec, in the same throwaway dir, the mod checks `codex login status` with the same unset env, no forced-login option and no `--ignore-user-config`. It proceeds only on exit 0 with the exact sanitized line `Logged in using ChatGPT` in stdout or stderr; anything else, including API-key login, fails closed without echoing output. The mod never runs login/logout.
- The body of `rewriter/.xdg/opencode/agents/prompt-rewriter.md` after its front matter is passed as trusted developer instructions. The redacted repository/AGENTS.md/draft message is the separate user prompt after `--`. Codex also applies its normal system context; see Safety.
- Unexpected tool items, stream errors, failed turns and incomplete streams are refused. Only a final `agent_message` (phase `final_answer` or legacy missing phase) after `turn.completed` is used; commentary-only runs are refused. Error messages never echo stream text or the draft.
- Same timeout, throwaway temp working directory and cleanup as opencode.

#### Claude

- claude runs as `claude -p` with tools, MCP, slash commands, session persistence and chrome disabled, safe mode with no tools, and `--output-format json`. Anthropic/Claude provider env vars are unset, and thinking is off (`MAX_THINKING_TOKENS=0`) to keep rewrites fast. Before exec the mod checks `claude auth status --json` and proceeds only for a first-party Claude subscription login (`claude.ai`). The mod never runs login/logout.
- The rewriter body is the system prompt for claude and developer instructions for codex. The redacted repository/AGENTS.md/draft message is the separate user prompt.

## Safety

- Local agents only; Claude Code, Codex and OpenCode only.
- Secrets in the repo name, `AGENTS.md` and draft are replaced by placeholders and restored locally on insert. Secrets are matched by pattern, so an unusual format can slip through; check the preview warnings.
- The chosen provider receives the redacted message. For opencode providers with a stored API key, the key is copied to the private temp dir for the run and deleted after. If the app is killed during a run with a stored-key provider, the copied key stays in that private directory (readable only by the user) until a rewrite started a few minutes later or more cleans it up. OAuth logins are not copied.
- Default opencode backend: the redacted repo name, `AGENTS.md` excerpt and draft go to the configured model. The rewriter runs in a private opencode config with every tool denied, in a throwaway data dir. The backend passes the message in memory-only mode except for stored-key providers, whose session database is a file in the same private dir, deleted after the run. Vertex uses ADC; other stored-key providers use the copied key; Ollama uses the narrowed provider block and sends the redacted message to the server in `options.baseURL`, which can be another machine.
- Opt-in codex backend: the redacted repo/AGENTS.md/draft message goes to the installed `codex` CLI as the user prompt and the rewriter body as developer instructions. Codex also receives its normal system context and is subject to the Codex CLI and ChatGPT account's own logging, telemetry and provider handling; `--ephemeral` only avoids session persistence, not all logging. The mod disables Codex tool features and refuses unexpected tool items, but the event parser does not guarantee the model had no tool access. The mod does not read or copy auth files; before exec it requires `codex login status` to show ChatGPT, with `forced_login_method="chatgpt"` and unset API/identity env.
- Claude backend: the redacted message goes to the installed `claude` CLI as the user prompt and the rewriter body as the system prompt. The mod disables Claude tool features and refuses unexpected output, but the event parser does not guarantee the model had no tool access.
- All backends run in a throwaway temp working dir, deleted after each run. The redacted message and CLI arguments are visible in the process list while the run lasts.
- Enter re-reads the composer first and refuses if the draft changed. Esc while inserting stops before the paste, and the overlay closes once it has stopped. If the draft was already cleared, the overlay says so, and the rewrite is left on the clipboard unless it holds secrets.
- The rewrite is never submitted, and your clipboard is restored after the paste.
- In Claude Code, drafts with pasted-text labels can be rewritten and the labels stay verbatim. Drafts with images or other attachments, drafts that are only pasted text, and drafts with a secret wrapped across lines are refused. Pasted content in other agents is refused.
- A cancelled run's throwaway dir is cleaned up by the next run.
- The paste goes to the focused terminal. The mod checks focus and the composer right before it, but the host's `terminal.paste` takes no target. A non-text clipboard (an image) is not preserved.
- A failed insert leaves the rewrite on your clipboard, unless it holds secrets: then the old clipboard is put back.
- Background replace never focuses a terminal or touches the clipboard. All of its input goes through `paste.py` and `herdr-core`: one call with at least 12 separate clear frames (rows + 1), sent once, then reads until two identical ones show the composer empty, then one bracketed paste. `paste.py` accepts only those two chunk forms, checks them before connecting, and refuses control bytes, so it cannot press Enter. The text is passed to local commands (the helper, the agent backend) as arguments, so other users of the same machine may see it in the process list while they run; drafts with detected secrets are not sent through the paste helper.
- If the draft changed, nothing is sent and the job waits as Ready. If the clear cannot be confirmed, nothing more is sent (the original is in Prompts). The original is put back only when the composer was seen cleared and the rewrite could not be sent. If the paste is not seen, nothing more is sent and the job is an error. Claude and OpenCode turn a multi-line paste into a chip; the same text is pasted once more to expand it. A rewrite that holds pasted-text labels is not accepted while it stays collapsed. Codex is never pasted twice; a doubled paste is repaired once for the others.
- A rewrite with warnings, secrets or added placeholders is never replaced automatically. Secrets are never sent through the helper; use Review, which inserts through the focused, clipboard path.
- Undo (20 s on the indicator, or from Prompts) refuses if the composer no longer holds exactly what the paste left, then puts the original back: the same words, with line breaks as the composer showed them. A line that exactly filled the box may come back joined to the next.
- History is saved in the app's localStorage (up to `history` entries). It holds the original and improved text with secrets replaced by placeholders (pattern based, so an unusual secret format can be stored). It never holds the secrets themselves. Jobs unfinished at close or on a layout switch become errors ("Interrupted by an app restart..." for ones saved unfinished). Prompts shows each entry, with Copy original, Copy improved, Insert, Undo and Clear history.
- Only the indicator block runs jobs. Without it, the shortcut works as the modal preview.
- Apart from the redacted history above, the mod does not log or write the draft, `AGENTS.md` or rewrite; this does not cover opencode, Codex, Claude or the model provider's own logs or telemetry.

The idea comes from indrazm/rephrase (idea only, no code).

## License

MIT
