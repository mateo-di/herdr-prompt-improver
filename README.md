# herdr-prompt-improver

A Herdr App overlay mod. It reads the draft in the focused Claude Code, Codex or OpenCode composer, rewrites it into a clear English prompt, and shows a preview. The default backend is opencode with Vertex; on a machine opted in, it can use the installed `codex` CLI with a ChatGPT subscription instead. Enter puts the rewrite into the same composer without submitting it. Esc cancels and leaves the draft untouched.

## Install

Symlink `mods/prompt-improver` into `~/.config/herdr-app/mods/`, or get it through herdr-glass. Herdr App hot-loads a mod folder as soon as `main.js` appears, and a mod loaded before its `mod.json` is given its own block in the live layout. So copy `mod.json` first, or copy the folder elsewhere and move it into `mods/` in one step. Then bind it in `~/.config/herdr-app/keys.json`:

```json
"ctrl-space shift-r": "mod.open:prompt-improver"
```

## Requirements

- Default backend: `opencode` on PATH with Vertex credentials. The model is a setting.
- Vertex models need `vertex_project` and `vertex_location`, set in `mod.json`, falling back to opencode's google-vertex provider options in `~/.config/opencode/opencode.json`, or present in Herdr App's environment (`GOOGLE_CLOUD_PROJECT`, `GOOGLE_VERTEX_LOCATION`).
- Alternative backend, opt-in per machine: the `codex` CLI on PATH signed in with a ChatGPT subscription. No API key is used, and `~/.config/opencode/opencode.json` is not read.
- Herdr App with local Claude Code, Codex or OpenCode agents.

## Settings

In `mods/prompt-improver/mod.json`, under `settings`:

- `model`: opencode model id (default `google-vertex/gemini-4-neon`)
- `timeout_ms`: how long to wait for the rewrite (default 120000)
- `max_draft_chars`: longer drafts are refused, not truncated (default 8000)
- `opencode`: the opencode command name or an absolute path (default `opencode`). A mise shim is resolved to the real binary automatically, because the private config dir hides mise's own config from the shim; for other version-manager shims, set the absolute path
- `vertex_project`, `vertex_location`: passed to opencode as `GOOGLE_CLOUD_PROJECT` and `GOOGLE_VERTEX_LOCATION`; an empty value falls back to `provider["google-vertex"].options.project` / `.location` in `~/.config/opencode/opencode.json`, and then to the inherited environment (default empty)
- `agents_md_chars`: how much of the repo's `AGENTS.md` is sent (default 4000)

### OpenAI ChatGPT subscription (opt-in)

opencode/Vertex stays the default. To use the installed `codex` CLI instead, create `~/.config/herdr-app/prompt-improver.json` (in `appHome()`, outside the linked mod files) on that machine:

```json
{ "backend": "codex" }
```

- Missing file means the default `{"backend":"opencode","replace":"auto","history":50}`. `backend` is `codex` or `opencode`. `replace` is `"auto"` (a finished rewrite replaces the draft in the background when it is safe) or `"confirm"` (it waits as Ready until you press Review). `history` is an integer 0..500: how many jobs are kept on disk; 0 keeps them in memory only. Unknown keys, wrong types and malformed JSON fail closed with an overlay error.
- No automatic fallback: if codex fails, the overlay shows the error. Remove the file or set `backend` to `opencode` to go back.
- codex runs as `codex exec` with user config ignored, ephemeral sessions, no subagents, read-only sandbox, web search disabled, project docs disabled, and shell, apps, browser, computer-use, plugins, hooks and image-generation features disabled. API/identity env vars (including `OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN` and workload/identity token vars) are unset, and `forced_login_method="chatgpt"` forces the ChatGPT subscription login.
- Before exec, in the same throwaway dir, the mod checks `codex login status` with the same unset env, no forced-login option and no `--ignore-user-config`. It proceeds only on exit 0 with the exact sanitized line `Logged in using ChatGPT` in stdout or stderr; anything else, including API-key login, fails closed without echoing output. The mod never runs login/logout.
- The body of `rewriter/.xdg/opencode/agents/prompt-rewriter.md` after its front matter is passed as trusted developer instructions. The redacted repository/AGENTS.md/draft message is the separate user prompt after `--`. Codex also applies its normal system context; see Safety.
- Unexpected tool items, stream errors, failed turns and incomplete streams are refused. Only a final `agent_message` (phase `final_answer` or legacy missing phase) after `turn.completed` is used; commentary-only runs are refused. Error messages never echo stream text or the draft.
- Same timeout, throwaway temp working directory and cleanup as opencode.

## Safety

- Local agents only; Claude Code, Codex and OpenCode only.
- Secrets in the repo name, `AGENTS.md` and draft are replaced by placeholders and restored locally on insert. Secrets are matched by pattern, so an unusual format can slip through; check the preview warnings.
- Default opencode backend: the redacted repo name, `AGENTS.md` excerpt and draft go to the configured Vertex model. The rewriter runs in a private opencode config with every tool denied, with a throwaway data dir and in-memory database, deleted after each run. Providers whose keys live in opencode's `auth.json` will not authenticate there (Vertex ADC works).
- Opt-in codex backend: the redacted repo/AGENTS.md/draft message goes to the installed `codex` CLI as the user prompt and the rewriter body as developer instructions. Codex also receives its normal system context and is subject to the Codex CLI and ChatGPT account's own logging, telemetry and provider handling; `--ephemeral` only avoids session persistence, not all logging. The mod disables Codex tool features and refuses unexpected tool items, but the event parser does not guarantee the model had no tool access. The mod does not read or copy auth files; before exec it requires `codex login status` to show ChatGPT, with `forced_login_method="chatgpt"` and unset API/identity env.
- Both backends run in a throwaway temp working dir, deleted after each run. The redacted message and CLI arguments are visible in the process list while the run lasts.
- Enter re-reads the composer first and refuses if the draft changed. Esc while inserting stops before the paste, and the overlay closes once it has stopped. If the draft was already cleared, the overlay says so, and the rewrite is left on the clipboard unless it holds secrets.
- The rewrite is never submitted, and your clipboard is restored after the paste.
- Drafts with pasted-content or image chips, or with a secret wrapped across lines, are refused.
- A cancelled run's throwaway dir is cleaned up by the next run.
- The paste goes to the focused terminal. The mod checks focus and the composer right before it, but the host's `terminal.paste` takes no target. A non-text clipboard (an image) is not preserved.
- A failed insert leaves the rewrite on your clipboard, unless it holds secrets: then the old clipboard is put back.
- Background replace never focuses a terminal or touches the clipboard. All of its input goes through `paste.py` and `herdr-core`: one call with at least 12 separate clear frames (rows + 1), sent once, then reads until two identical ones show the composer empty, then one bracketed paste. `paste.py` accepts only those two chunk forms, checks them before connecting, and refuses control bytes, so it cannot press Enter. The text is passed to local commands (the helper, the agent backend) as arguments, so other users of the same machine may see it in the process list while they run; drafts with detected secrets are not sent through the paste helper.
- If the draft changed, nothing is sent and the job waits as Ready. If the clear cannot be confirmed, nothing more is sent (the original is in Prompts). The original is put back only when the composer was seen cleared and the rewrite could not be sent. If the paste is not seen, nothing more is sent and the job is an error. Claude and OpenCode turn a multi-line paste into a chip; the same text is pasted once more to expand it. Codex is never pasted twice; a doubled paste is repaired once for the others.
- A rewrite with warnings, secrets or added placeholders is never replaced automatically. Secrets are never sent through the helper; use Review, which inserts through the focused, clipboard path.
- Undo (20 s on the indicator, or from Prompts) refuses if the composer no longer holds exactly what the paste left, then puts the original back: the same words, with line breaks as the composer showed them. A line that exactly filled the box may come back joined to the next.
- History is saved in the app's localStorage (up to `history` entries). It holds the original and improved text with secrets replaced by placeholders (pattern based, so an unusual secret format can be stored). It never holds the secrets themselves. Jobs unfinished at close or on a layout switch become errors ("Interrupted by an app restart..." for ones saved unfinished). Prompts shows each entry, with Copy original, Copy improved, Insert, Undo and Clear history.
- Only the indicator block runs jobs. Without it, the shortcut works as the modal preview.
- Apart from the redacted history above, the mod does not log or write the draft, `AGENTS.md` or rewrite; this does not cover opencode, Codex or the model provider's own logs or telemetry.

The idea comes from indrazm/rephrase (idea only, no code).

## License

MIT
