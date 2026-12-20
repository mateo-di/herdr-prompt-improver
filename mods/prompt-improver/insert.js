// Puts a rewrite into an agent's composer: the host calls are injected so the
// sequence can be tested with fakes. It never sends Enter, and it never pastes
// into anything that is not that agent's composer.

import { clearKeys, pasteChips } from "./improver.js";

const FOCUS_MS = 80;
const POLL_MS = 100;
const CLEAR_TRIES = 15;
const PASTE_TRIES = 30;
const HEAD_CHARS = 40;

const failure = (message) => ({ ok: false, message });
const norm = (s) => String(s).replace(/\s+/g, " ").trim();

// Cleared: the composer is there and empty, or what is left holds none of the
// draft's rows. A greyed suggestion in an emptied composer reads as text.
function isCleared(composer, rows) {
  if (!composer) return false;
  if (composer.empty) return true;
  const left = norm(composer.text);
  return !rows.some((row) => row !== "" && left.includes(row));
}

// deps: { run(name, args), focused(), readScreen(terminal), readClipboard(),
//         writeClipboard(text), sleep(ms), extract(kind, screen) } where extract
// is improver.js's readComposer. `hasSecrets` says the prompt holds restored
// secrets, which must never be left on the clipboard. Resolves { ok: true } or
// { ok: false, message }. A prompt without secrets stays on the clipboard when
// the insert fails, and the old clipboard comes back only once the paste shows.
export async function insertRewrite(deps, { terminal, kind, draft, prompt, hasSecrets = false }) {
  const { run, focused, readScreen, readClipboard, writeClipboard, sleep, extract } = deps;
  const composer = async () => extract(kind, await readScreen(terminal));
  const focusOk = () => {
    const f = focused();
    return f?.terminal === terminal && (f.shown == null || f.shown === terminal);
  };
  let saved;
  let touched = false;
  const abandon = (message) => {
    if (hasSecrets) {
      if (touched) {
        try {
          writeClipboard(saved ?? "");
        } catch {}
      }
      return failure(`${message} The rewrite holds secrets, so it was not left on the clipboard; run it again.`);
    }
    try {
      writeClipboard(prompt);
      return failure(`${message} The rewrite is on your clipboard.`);
    } catch {
      return failure(`${message} The rewrite could not be copied to the clipboard.`);
    }
  };

  const before = await composer();
  if (!before || before.empty || before.text !== draft.text) {
    return failure("The draft changed. Close this and run it again.");
  }
  run("pane.focus", { terminal });
  await sleep(FOCUS_MS);
  if (!focusOk()) return failure("Could not focus the agent's terminal; nothing was sent.");

  try {
    const original = before.parts.map(norm);
    for (const keys of clearKeys(kind, before.rows.length)) run("terminal.send_key", { keys, terminal });
    let cleared = null;
    for (let i = 0; i < CLEAR_TRIES; i++) {
      await sleep(POLL_MS);
      cleared = await composer();
      if (isCleared(cleared, original)) break;
    }
    if (!isCleared(cleared, original)) return abandon("Could not clear the composer. Nothing was pasted.");

    run("pane.focus", { terminal });
    await sleep(FOCUS_MS);
    const again = await composer();
    if (!isCleared(again, original)) return abandon("Could not clear the composer. Nothing was pasted.");
    // No await from here to the paste: the focus checked is the focus pasted into.
    if (!focusOk()) return abandon("The terminal lost focus. Nothing was pasted.");
    saved = readClipboard();
    touched = true;
    writeClipboard(prompt);
    run("terminal.paste");

    const head = norm(prompt).slice(0, HEAD_CHARS);
    const chipsBefore = again.empty ? [] : pasteChips(again.text);
    for (let i = 0; i < PASTE_TRIES; i++) {
      await sleep(POLL_MS);
      const now = await composer();
      if (!now || now.empty) continue;
      if (norm(now.text).includes(head) || pasteChips(now.text).some((c) => !chipsBefore.includes(c))) {
        writeClipboard(saved ?? "");
        return { ok: true };
      }
    }
    return abandon("The paste was not seen in the composer.");
  } catch {
    return abandon("Inserting failed.");
  }
}
