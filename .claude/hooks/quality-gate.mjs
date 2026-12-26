// Quality gate for Claude Code. Configuration: quality-gate.json next to this file.
//   start  SessionStart  remembers what was already changed, so only this session's work is checked
//   edit   PostToolUse   formats the file Claude edited, and never any other file
//   stop   Stop          runs the checks for what changed; Claude keeps working while a check fails
// It never blocks on missing tools or timeouts, twice on the same failure, or more than 5 times per turn.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOOK_DIR = path.dirname(fileURLToPath(import.meta.url));
const MAX_BLOCKS = 5;
const WINDOWS = process.platform === "win32";

const mode = process.argv[2];
const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
const config = JSON.parse(fs.readFileSync(path.join(HOOK_DIR, "quality-gate.json"), "utf8"));
const hash = (value) => createHash("sha1").update(value).digest("hex");
const now = () => Math.floor(Date.now() / 1000);
const stateDir = path.join(
  process.env.QUALITY_GATE_STATE || path.join(os.tmpdir(), "claude-quality-gate"),
  hash(`${input.session_id}|${HOOK_DIR}`).slice(0, 16),
);

function git(cwd, ...args) {
  try {
    const options = {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 1 << 28,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    };
    return execFileSync("git", args, options);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- repository and state

function repoOf(dir) {
  const out = git(dir, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir");
  if (!out) return null;
  const [root, common] = out.trim().split(/\r?\n/);
  return { root: path.normalize(root), common };
}

/** Root of the checkout that holds `dir`, if it is this repository or one of its worktrees. */
function ownRoot(dir) {
  const repo = fs.existsSync(dir) ? repoOf(dir) : null;
  return repo && repo.common === repoOf(HOOK_DIR)?.common ? repo.root : null;
}

function fingerprint(root, file) {
  try {
    const full = path.join(root, file);
    const { size, mtimeMs } = fs.statSync(full);
    return size > 1e7 ? `${size} ${mtimeMs}` : hash(fs.readFileSync(full));
  } catch {
    return "deleted";
  }
}

function dirtyFiles(root) {
  const entries = (git(root, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames") ?? "").split(
    "\0",
  );
  return entries.filter(Boolean).map((entry) => entry.slice(3));
}

// One file per checkout in "roots", one per edited file in "edits": edit hooks of one session can run in parallel.
const stateFile = (kind, key) => path.join(stateDir, kind, `${hash(key).slice(0, 16)}.json`);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function readAll(kind) {
  const dir = path.join(stateDir, kind);
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
  return names.map((name) => readJson(path.join(dir, name))).filter(Boolean);
}

function writeJson(file, value) {
  const draft = `${file}.${process.pid}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(draft, JSON.stringify(value));
  try {
    fs.renameSync(draft, file);
  } catch {
    fs.rmSync(draft, { force: true }); // Windows: a parallel hook is writing the same file, its version is as good
  }
}

const loadState = (root) => readJson(stateFile("roots", root));
const saveState = (state) => writeJson(stateFile("roots", state.root), state);
const editedFiles = (root) => new Set(readAll("edits").flatMap((edit) => (edit.root === root ? [edit.file] : [])));

/** HEAD's movements in this checkout, newest first. */
function reflog(root) {
  const lines = (git(root, "log", "-g", "--date=unix", "--format=%gd %H %gs", "HEAD") ?? "").split("\n");
  return lines.flatMap((line) => {
    const entry = /^\S+@\{(\d+)\} (\w+) ?(.*)$/.exec(line);
    return entry ? [{ time: Number(entry[1]), commit: entry[2], action: entry[3] }] : [];
  });
}

function snapshot(root) {
  const known = readAll("roots").map((state) => state.since);
  const since = Math.min(now(), ...known);
  // A worktree made during the session has no older work in it.
  const isNew = known.length > 0 && fs.statSync(path.join(root, ".git")).birthtimeMs / 1000 >= since;
  const log = reflog(root);
  return {
    root,
    since,
    logged: known.length ? log.filter((entry) => entry.time < since).length : log.length,
    files: isNew ? {} : Object.fromEntries(dirtyFiles(root).map((file) => [file, fingerprint(root, file)])),
    results: {},
    hinted: [],
    blocks: 0,
  };
}

/** Files of the commits made here since the snapshot. Pulls, merges and checkouts bring in the work of others. */
function committedFiles({ root, logged }) {
  const log = reflog(root);
  return log.slice(0, Math.max(0, log.length - logged)).flatMap(({ commit, action }, index) => {
    if (!/^(commit(?! \(merge\))|cherry-pick|revert)/.test(action)) return [];
    const range = log[index + 1] ? [log[index + 1].commit, commit] : ["--root", commit];
    const out = git(root, "diff-tree", "-r", "--no-commit-id", "--name-only", "--no-renames", "-z", ...range);
    return (out ?? "").split("\0").filter(Boolean);
  });
}

/** Map of file to fingerprint for everything changed since the snapshot. */
function changedFiles(state) {
  const edited = editedFiles(state.root);
  const files = [...new Set([...dirtyFiles(state.root), ...committedFiles(state), ...edited])].sort();
  const prints = files.map((file) => [file, fingerprint(state.root, file)]);
  return new Map(prints.filter(([file, print]) => edited.has(file) || print !== state.files[file]));
}

// ---------------------------------------------------------------- running tools

function findProgram(name) {
  if (name === "node") return process.execPath;
  const extensions = WINDOWS ? [".exe", ".cmd", ".bat"] : [""];
  for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter)) {
    for (const extension of extensions) {
      const candidate = path.join(dir, name + extension);
      if (dir && fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const isBatch = (program) => /\.(cmd|bat)$/i.test(program);

function stopTree(child) {
  if (!WINDOWS) return process.kill(-child.pid, "SIGKILL");
  execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
}

/** Resolves to { status: "ok" | "failed" | "missing" | "timeout", output }. */
function run(root, [name, ...args], timeoutSeconds = 180) {
  const program = findProgram(name);
  if (!program) return Promise.resolve({ status: "missing", output: `${name} not found` });
  const options = { cwd: root, env: { ...process.env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] };
  let child;
  if (isBatch(program)) {
    // Batch files need cmd.exe. Quotes make & | ( ) literal; " and % cannot be made safe, see runOnFiles.
    const quoted = [program, ...args].map((arg) => `"${arg}"`).join(" ");
    child = spawn(quoted, { ...options, shell: true, windowsHide: true });
  } else {
    child = spawn(program, args, { ...options, detached: !WINDOWS, windowsHide: true });
  }
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    const collect = (chunk) => (output = (output + chunk).slice(-200_000));
    child.stdout.setEncoding("utf8").on("data", collect);
    child.stderr.setEncoding("utf8").on("data", collect);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        stopTree(child);
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutSeconds * 1000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ status: "missing", output: error.message });
    });
    const finish = (code) => {
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ status: timedOut ? "timeout" : code === 0 ? "ok" : "failed", output });
    };
    child.on("close", finish);
    // A process left in the background keeps the pipes open, then "close" never comes.
    child.on("exit", (code) => setTimeout(finish, 1000, code).unref());
  });
}

/** Appends the files to the command, in as many runs as the length of a command line needs. */
async function runOnFiles(root, command, files, timeoutSeconds) {
  const batch = isBatch(findProgram(command[0]) ?? "");
  const usable = files.filter((file) => !batch || !/["%\r\n]/.test(file));
  if (!usable.length) return { status: "ok", output: "" };
  const limit = (batch ? 7000 : 25_000) - command.join(" ").length;
  const groups = [[]];
  let length = 0;
  for (const file of usable) {
    const name = file.startsWith("-") ? `./${file}` : file;
    length += name.length + 3;
    if (length > limit && groups.at(-1).length) {
      groups.push([]);
      length = name.length + 3;
    }
    groups.at(-1).push(name);
  }
  const results = [];
  for (const group of groups) {
    results.push(await run(root, [...command, ...group], timeoutSeconds));
    if (["missing", "timeout"].includes(results.at(-1).status)) return results.at(-1);
  }
  const failed = results.filter((result) => result.status === "failed");
  return { status: failed.length ? "failed" : "ok", output: failed.map((result) => result.output).join("\n") };
}

const matches = (rule, file) =>
  rule.files.some((glob) => path.posix.matchesGlob(file, glob)) &&
  !rule.skip?.some((glob) => path.posix.matchesGlob(file, glob));
const ready = (root, rule) => !rule.needs || fs.existsSync(path.join(root, rule.needs));

// ---------------------------------------------------------------- hook events

function onStart() {
  const root = ownRoot(input.cwd ?? process.cwd());
  if (!root) return;
  const state = loadState(root);
  if (!state) return saveState(snapshot(root));
  if (input.source !== "resume") return;
  // The session was closed. What changed since its last turn, and not through Claude's edits, is the owner's.
  for (const file of dirtyFiles(root)) {
    const print = fingerprint(root, file);
    if (print !== state.seen?.[file]) state.files[file] = print;
  }
  saveState({ ...state, logged: reflog(root).length });
}

async function onEdit() {
  const edited = input.tool_input?.file_path;
  if (!edited || !fs.existsSync(edited)) return;
  const real = fs.realpathSync.native(edited);
  const root = ownRoot(path.dirname(real));
  if (!root) return;
  const file = path.relative(root, real).split(path.sep).join("/");
  if (!loadState(root)) saveState(snapshot(root));
  writeJson(stateFile("edits", `${root}|${file}`), { root, file });
  for (const rule of config.format ?? []) {
    if (matches(rule, file) && ready(root, rule)) await runOnFiles(root, rule.run, [file], 60);
  }
}

function knownStates() {
  const current = ownRoot(input.cwd ?? process.cwd());
  if (current && !loadState(current)) saveState(snapshot(current));
  // Git answers for the surrounding repository when only the folder of a removed worktree is left.
  return readAll("roots").filter((state) => ownRoot(state.root) === state.root);
}

async function checkRoot(state) {
  const { root } = state;
  const changed = changedFiles(state);
  const failures = [];
  const notes = [];
  let news = false;
  const jobs = (config.checks ?? []).map(async (check) => {
    const files = [...changed.keys()].filter((file) => matches(check, file));
    const signature = hash(files.map((file) => file + changed.get(file)).join("\n"));
    const last = state.results[check.name];
    if (!files.length || (last?.signature === signature && last.status !== "failed")) return;
    const skip = (note) => {
      if (!state.hinted.includes(check.name)) notes.push(note);
      state.hinted = [...new Set([...state.hinted, check.name])];
    };
    if (!ready(root, check)) return skip(`${check.name} skipped, run "${check.setup}" in ${root}`);
    const existing = files.filter((file) => fs.existsSync(path.join(root, file)));
    const { status, output } = check.passFiles
      ? await runOnFiles(root, check.run, existing, check.timeoutSeconds)
      : await run(root, check.run, check.timeoutSeconds);
    if (status === "missing") return skip(`${check.name} skipped in ${root}: ${output}`);
    if (status === "timeout") notes.push(`${check.name} took too long in ${root}`);
    if (status === "failed") {
      failures.push({ check, output });
      news ||= last?.signature !== signature;
    }
    state.results[check.name] = { signature, status };
  });
  await Promise.all(jobs);
  if (!input.stop_hook_active) state.blocks = 0;
  const block = news && state.blocks < MAX_BLOCKS;
  if (block) state.blocks += 1;
  saveState({ ...state, seen: Object.fromEntries(changed) });
  return { root, failures, notes, block };
}

const tail = (text) => text.trim().split(/\r?\n/).slice(-60).join("\n").slice(-5000);

async function onStop() {
  const busy = (input.background_tasks ?? []).some(
    (task) => ["subagent", "workflow", "teammate"].includes(task.type) && task.status === "running",
  );
  if (busy) return;
  const results = [];
  for (const state of knownStates()) results.push(await checkRoot(state));
  const notes = results.flatMap((result) => result.notes);
  const failed = results.filter((result) => result.failures.length);
  const names = failed.flatMap((result) => result.failures.map(({ check }) => check.name));
  const answer = {};
  if (results.some((result) => result.block)) {
    const details = failed.flatMap(({ root, failures }) =>
      failures.map(({ check, output }) => `## ${check.name} (${check.run.join(" ")}, in ${root})\n${tail(output)}`),
    );
    answer.decision = "block";
    answer.reason = [
      "Quality checks failed. Fix the cause; do not disable rules or weaken tests to get past them.",
      "If a failure already existed or comes from someone else's change, leave it, tell the user, and finish.",
      ...details,
    ].join("\n\n");
  } else if (failed.length) {
    notes.push(`still failing: ${names.join(", ")}`);
  }
  if (notes.length) answer.systemMessage = `Quality gate: ${notes.join("; ")}`;
  if (Object.keys(answer).length) console.log(JSON.stringify(answer));
}

await { start: onStart, edit: onEdit, stop: onStop }[mode]();
