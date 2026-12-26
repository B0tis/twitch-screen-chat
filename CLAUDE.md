# Twitch Screen Chat

Transparent chat overlay for Windows (Electron, plain JavaScript, ES modules, no build step). It shows Twitch, YouTube
and TikTok chat above a game. Features and structure: `README.md`.

## Commands

```bash
npm install
npm start
npm test
npm run dist     # portable exe and installer in dist/
```

Screenshots without clicking (PowerShell). More options stand at the top of `scripts/capture.js`:

```powershell
$env:TSC_USER_DATA="$env:TEMP\tsc"; $env:TSC_CAPTURE_DIR="$env:TEMP\tsc-shots"; npx electron scripts/capture.js
```

Always set `TSC_USER_DATA`, so the owner's own settings stay untouched.

## Rules

- The overlay runs above a game. Keep it light: no work per frame without need, remove old messages from the DOM, no
  leaking timers or sockets after a reconnect.
- When locked with click-through on, every click goes to the game. The overlay must not take the focus from it.
- Chat text is untrusted. Build it with `textContent` and DOM nodes, never with `innerHTML`. Keep `contextIsolation`,
  `sandbox` and the content security policies as strict as they are.
- Chat is read anonymously. No login, no API key. A new service is named in the README, with what is sent to it.
- Platforms change without notice: a broken connection shows a clear state, retries with a pause, and never affects the
  other platforms.
- Logic that can be tested lives in `src/overlay/lib/`, `src/main/platforms/` or `src/shared/` with a test in `test/`.
- A new setting needs a default in `src/shared/defaults.js`; old settings files must keep working.

## Working method

- `.claude/hooks/quality-gate.mjs` runs the syntax check and all tests before a turn ends.
- Bug in parsing or layout: failing test first, with a real message as sample.
- One topic per PR. UI changes carry before/after screenshots.
