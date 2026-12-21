# herdr-prompt-improver

A Herdr App overlay mod. It reads the draft in the focused Claude Code, Codex or OpenCode composer, rewrites it into a clear English prompt with opencode, and shows a preview. Enter puts the rewrite into the same composer without submitting it. Esc cancels and leaves the draft untouched.

## Install

Symlink `mods/prompt-improver` into `~/.config/herdr-app/mods/`, or get it through herdr-glass. Herdr App hot-loads a mod folder as soon as `main.js` appears, and a mod loaded before its `mod.json` is given its own block in the live layout. So copy `mod.json` first, or copy the folder elsewhere and move it into `mods/` in one step. Then bind it in `~/.config/herdr-app/keys.json`:

```json
"ctrl-space shift-r": "mod.open:prompt-improver"
```

## Requirements

- `opencode` on PATH with Vertex credentials. The model is a setting.
- Vertex models need `vertex_project` and `vertex_location`, set in `mod.json`, falling back to opencode's google-vertex provider options in `~/.config/opencode/opencode.json`, or present in Herdr App's environment (`GOOGLE_CLOUD_PROJECT`, `GOOGLE_VERTEX_LOCATION`).
- Herdr App with local Claude Code, Codex or OpenCode agents.

## Settings

In `mods/prompt-improver/mod.json`, under `settings`:

- `model`: opencode model id (default `google-vertex/gemini-4-neon`)
- `timeout_ms`: how long to wait for the rewrite (default 45000)
- `max_draft_chars`: longer drafts are refused, not truncated (default 8000)
- `opencode`: the opencode command name or an absolute path (default `opencode`). A mise shim is resolved to the real binary automatically, because the private config dir hides mise's own config from the shim; for other version-manager shims, set the absolute path
- `vertex_project`, `vertex_location`: passed to opencode as `GOOGLE_CLOUD_PROJECT` and `GOOGLE_VERTEX_LOCATION`; an empty value falls back to `provider["google-vertex"].options.project` / `.location` in `~/.config/opencode/opencode.json`, and then to the inherited environment (default empty)
- `agents_md_chars`: how much of the repo's `AGENTS.md` is sent (default 4000)

## Safety

- Local agents only; Claude Code, Codex and OpenCode only.
- The model sees only the repo name, an `AGENTS.md` excerpt and the draft. Secrets in them are replaced by placeholders and restored locally on insert.
- The rewriter runs in a private opencode config with every tool denied, with a throwaway data dir and in-memory database, deleted after each run. Providers whose keys live in opencode's `auth.json` will not authenticate there (Vertex ADC works). The redacted message is visible in the process list while the run lasts.
- Enter re-reads the composer first and refuses if the draft changed. Esc while inserting stops before the paste, and the overlay closes once it has stopped. If the draft was already cleared, the overlay says so, and the rewrite is left on the clipboard unless it holds secrets.
- The rewrite is never submitted, and your clipboard is restored after the paste.
- Drafts with pasted-content or image chips, or with a secret wrapped across lines, are refused. Secrets are matched by pattern, so an unusual format can slip through; check the preview warnings.
- A cancelled run's throwaway dir is cleaned up by the next run.
- The paste goes to the focused terminal. The mod checks focus and the composer right before it, but the host's `terminal.paste` takes no target. A non-text clipboard (an image) is not preserved.
- A failed insert leaves the rewrite on your clipboard, unless it holds secrets: then the old clipboard is put back.
- Nothing (draft, `AGENTS.md`, rewrite) is logged or written to a file.

The idea comes from indrazm/rephrase (idea only, no code).

## License

MIT
