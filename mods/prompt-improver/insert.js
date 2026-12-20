// Puts a rewrite into an agent's composer: the host calls are injected so the
// sequence can be tested with fakes. It never sends Enter, and it never pastes
// into anything that is not that agent's composer.

import { clearKeys } from "./improver.js";

const FOCUS_MS = 80;
const KEYS_MS = 150;
const POLL_MS = 100;
const POLL_TRIES = 15;

const failure = (message) => ({ ok: false, message });

// deps: { run(name, args), focused(), readScreen(terminal), readClipboard(),
//         writeClipboard(text), sleep(ms), extract(kind, screen) } where extract
// is improver.js's readComposer. Resolves { ok: true } or { ok: false, message }.
// Once a key has been sent, the rewrite stays on the clipboard on any failure
// and the old clipboard is only put back after the paste shows in the composer.
export async function insertRewrite(deps, { terminal, kind, draft, prompt }) {
  const { run, focused, readScreen, readClipboard, writeClipboard, sleep, extract } = deps;
  const composer = async () => extract(kind, await readScreen(terminal));
  const focusOk = () => {
    const f = focused();
    return f?.terminal === terminal && (f.shown == null || f.shown === terminal);
  };
  const focusTerminal = async () => {
    run("pane.focus", { terminal });
    await sleep(FOCUS_MS);
    return focusOk();
  };
  const keepRewrite = (message) => {
    try {
      writeClipboard(prompt);
    } catch {}
    return failure(`${message} The rewrite is on your clipboard.`);
  };

  const before = await composer();
  if (!before || before.empty || before.text !== draft.text) {
    return failure("The draft changed. Close this and run it again.");
  }
  if (!(await focusTerminal())) return failure("Could not focus the agent's terminal; nothing was sent.");

  try {
    const rows = before.rows.length;
    for (let i = 0; i < rows; i++) run("terminal.send_key", { keys: "down", terminal });
    for (const keys of clearKeys(kind, rows)) run("terminal.send_key", { keys, terminal });
    await sleep(KEYS_MS);
    const cleared = await composer();
    if (!cleared?.empty) return keepRewrite("Could not clear the composer.");
    if (!(await focusTerminal())) return keepRewrite("The terminal lost focus.");

    const saved = readClipboard();
    writeClipboard(prompt);
    run("terminal.paste");
    for (let i = 0; i < POLL_TRIES; i++) {
      await sleep(POLL_MS);
      const now = await composer();
      if (now && !now.empty) {
        writeClipboard(saved ?? "");
        return { ok: true };
      }
    }
    return failure("The paste was not seen in the composer. The rewrite is on your clipboard.");
  } catch {
    return keepRewrite("Inserting failed.");
  }
}
