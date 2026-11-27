// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0
//
// Blast Radius: holds a risky shell command and shows what it would change.
//
// Ported from the Claude Code mod (hooks/blast/blast-radius.mjs). There the
// tool.call hook opened a pane with Proceed and Cancel and held the call itself.
// agy has no panes, but its PreToolUse hook can answer `force_ask`: the CLI then
// shows its own approval prompt, ignoring any "always allow", with the report as
// the reason. Approve is Proceed, Deny is Cancel; the CLI does the holding, the
// interrupt and the one-at-a-time ordering. The classifier and the measuring
// below are the original's, unchanged; `$` is a small stand-in for the engine.
//
// hooks.json runs it on PreToolUse for run_command:
//   stdin  {"toolCall":{"name":"run_command","args":{"CommandLine":"rm -rf x"}},"cwd":"..."}
//   stdout {"decision":"ask"} (agy decides as usual) or {"decision":"force_ask","reason":"..."}

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const LIST_MAX = 10;

// ---- What counts as risky -------------------------------------------------

// sudo options that take a value, so the value isn't read as the command.
const SUDO_VALUE_OPTIONS = new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U"]);
// Commands that only read, so a bare word "migrate" in them isn't a migration.
const READ_ONLY = new Set(["ls", "cat", "echo", "printf", "grep", "rg", "find", "less", "head", "tail", "cd", "git"]);

/** A folder a later `cd arg` moves to, given the folder so far (null = the session folder). */
function joinDir(dir, arg) {
  if (arg === undefined || arg === "~" || arg.startsWith("/") || arg.startsWith("~/")) {
    return arg ?? "~";
  }
  return dir ? `${dir}/${arg}` : arg;
}

/** The first risky segment of a shell command, or null. */
function classify(command) {
  let dir = null; // where a `cd` earlier on the line moved to; null means the session folder
  const scopes = []; // dir to restore when a ( subshell ) closes
  const pushed = []; // pushd stack, for popd
  for (const raw of command.split(/&&|\|\||;|\||\n/)) {
    const opens = (raw.match(/^\s*\(+/)?.[0].trim().length) ?? 0;
    // Trailing redirects and & don't hide a closing ) : `(cd sub && make) > log`.
    const tail = raw.replace(/(?:\s*(?:\d*>>?|&>>?|<)\s*\S+|\s*&)+\s*$/, "");
    const closes = (tail.match(/\)+\s*$/)?.[0].trim().length) ?? 0;
    for (let k = 0; k < opens; k += 1) {
      scopes.push(dir);
    }
    const risk = classifySegment(raw, dir, pushed);
    if (risk !== null && risk.cd === undefined) {
      return risk;
    }
    if (risk !== null) {
      dir = risk.cd; // a cd, pushd or popd moved the folder
    }
    for (let k = 0; k < closes && scopes.length > 0; k += 1) {
      dir = scopes.pop(); // a cd inside ( ... ) doesn't outlive it
    }
  }
  return null;
}

// Words that can come before the real command without changing what it does.
const PREFIXES = new Set(["command", "exec", "env", "nohup", "time", "then", "do", "else", "!"]);

/** One segment: a risk, { cd } for a folder change, or null. */
function classifySegment(segment, dir, pushed) {
  {
    const words = tokenize(segment.trim().replace(/^[({]+\s*/, "").replace(/\s*[)}]+$/, ""));
    while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
      words.shift(); // leading VAR=value
    }
    if (words[0] === "sudo") {
      words.shift();
      while (words.length > 0 && words[0].startsWith("-")) {
        const option = words.shift();
        if (SUDO_VALUE_OPTIONS.has(option)) {
          words.shift();
        }
      }
    }
    while (words.length > 0 && (PREFIXES.has(words[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) {
      words.shift();
    }
    if (words[0] === "nice") {
      words.shift();
      if (words[0] === "-n") {
        words.splice(0, 2);
      } else if (/^-\d+$/.test(words[0] ?? "")) {
        words.shift();
      }
    }
    const [first, ...args] = words;
    if (first === undefined) {
      return null;
    }
    const cmd = first.replace(/^\\/, ""); // \rm skips aliases; it's still rm
    if (cmd === "cd") {
      return { cd: args[0] === "-" ? "-" : joinDir(dir, args[0]) };
    }
    if (cmd === "pushd") {
      pushed.push(dir);
      return { cd: joinDir(dir, args[0]) };
    }
    if (cmd === "popd") {
      return { cd: pushed.length > 0 ? pushed.pop() : "-" };
    }
    if (cmd === "rm" || cmd.endsWith("/rm")) {
      const flags = args.filter((a) => a.startsWith("-"));
      const recursive = flags.some((f) => f === "--recursive" || (/^-[^-]/.test(f) && /[rR]/.test(f)));
      const force = flags.some((f) => f === "--force" || (/^-[^-]/.test(f) && f.includes("f")));
      const targets = args.filter((a) => !a.startsWith("-") || a === "-");
      // A plain `rm *.log` removes many files at once, so a wildcard counts too.
      if (recursive || force || targets.some((t) => /[*?[]/.test(t))) {
        return { kind: "rm", label: `rm ${flags.join(" ")}`.trim(), targets, dir };
      }
    }
    if (cmd === "shred" || cmd === "truncate" || cmd === "unlink") {
      const targets = [];
      for (let i = 0; i < args.length; i += 1) {
        if (cmd === "truncate" && ["-s", "--size", "-r", "--reference"].includes(args[i])) {
          i += 1; // the option's value is not a file
        } else if (!args[i].startsWith("-")) {
          targets.push(args[i]);
        }
      }
      return { kind: "rm", verb: cmd === "unlink" ? "delete" : "overwrite", label: cmd, targets, dir };
    }
    if (cmd === "find" && args.includes("-delete")) {
      // -exec and friends would run during measuring, so they are never measured.
      const unsafe = args.some((a) => /^-(?:exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/.test(a));
      return unsafe
        ? { kind: "opaque", label: "find -delete", note: "This find also runs commands or writes files, so it can't be measured safely.", dir }
        : { kind: "find-delete", label: "find -delete", args, dir };
    }
    if (cmd === "dd") {
      const target = args.find((a) => a.startsWith("of="));
      if (target !== undefined && target !== "of=/dev/null") {
        return { kind: "opaque", label: `dd ${target}`, note: "dd overwrites its target from the start; how much depends on its other options.", dir };
      }
    }
    if (["bash", "sh", "zsh", "dash"].includes(cmd)) {
      // `bash -c "rm -rf x"` is still rm -rf x.
      const at = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
      if (at >= 0 && args[at + 1] !== undefined) {
        const inner = classify(args[at + 1]);
        if (inner !== null) {
          return inner;
        }
      }
    }
    if (cmd === "eval") {
      const inner = classify(args.join(" "));
      if (inner !== null) {
        return inner;
      }
    }
    if (cmd === "xargs") {
      let i = 0;
      while (i < args.length && args[i].startsWith("-")) {
        i += ["-I", "-n", "-P", "-d", "-E", "-L", "-s", "-a"].includes(args[i]) ? 2 : 1;
      }
      const inner = args.slice(i);
      const name = (inner[0] ?? "").replace(/^.*\//, "");
      const innerRisk = inner.length > 0 ? classifySegment(inner.join(" "), dir, pushed) : null;
      if (["rm", "shred", "truncate", "unlink"].includes(name) || (innerRisk !== null && innerRisk.cd === undefined)) {
        return { kind: "opaque", label: `xargs ${name}`, note: "The file names come from the pipe, so they can't be listed before it runs.", dir };
      }
    }
    if (cmd === "git") {
      // Git's own options come before the subcommand; -C moves where it runs.
      let gitDir = dir;
      let i = 0;
      while (i < args.length && args[i].startsWith("-")) {
        if (args[i] === "-C" && i + 1 < args.length) {
          gitDir = joinDir(gitDir, args[i + 1]);
          i += 2;
        } else if (args[i] === "-c" && i + 1 < args.length) {
          i += 2;
        } else {
          i += 1;
        }
      }
      const sub = args[i];
      const rest = args.slice(i + 1);
      if (sub === "reset" && rest.includes("--hard")) {
        return { kind: "git-reset", label: "git reset --hard", args: rest, dir: gitDir };
      }
      if (sub === "clean") {
        return { kind: "git-clean", label: "git clean", args: rest, dir: gitDir };
      }
      if (sub === "push" && rest.some((a) => a === "--force" || a === "-f" || a.startsWith("--force-with-lease") || /^\+/.test(a))) {
        return { kind: "git-push-force", label: "git push --force", args: rest, dir: gitDir };
      }
      const stagedOnly = sub === "restore" && rest.includes("--staged") && !rest.includes("--worktree") && !rest.includes("-W");
      if ((sub === "checkout" || sub === "restore") && rest.includes(".") && !stagedOnly) {
        return { kind: "git-checkout", label: `git ${sub} -- .`, args: rest, dir: gitDir };
      }
    }
    const joined = words.join(" ");
    if (/\balembic\s+upgrade\b/.test(joined)) {
      return { kind: "migrate", tool: "alembic", label: "alembic upgrade", dir };
    }
    if (/\bdb:migrate(?!:status\b)/.test(joined)) {
      return { kind: "migrate", tool: "rails", label: "db:migrate", dir };
    }
    if (/\bprisma\s+migrate\b/.test(joined)) {
      return { kind: "migrate", tool: "prisma", label: "prisma migrate", dir };
    }
    if (/\bmanage\.py\s+migrate\b/.test(joined)) {
      return { kind: "migrate", tool: "django", label: "manage.py migrate", dir };
    }
    if (!READ_ONLY.has(cmd) && args.includes("migrate")) {
      return { kind: "migrate", tool: "unknown", label: "migrate", dir };
    }
  }
  return null;
}

// Resolves a `cd` target to an absolute folder, or null if it doesn't exist.
// The target is passed as an argument, never as source.
const CD_SCRIPT = `unset CDPATH; d="$1"; case "$d" in "~") d="$HOME";; "~/"*) d="$HOME/\${d#\\~/}";; esac; cd -- "$d" 2>/dev/null && pwd -P`;

async function resolveDir($, sessionCwd, dir) {
  if (dir === "-") {
    return null; // `cd -` depends on the shell's history
  }
  const run = await $.process.run(["bash", "-c", CD_SCRIPT, "blast-radius", dir], { cwd: sessionCwd, timeoutMs: 5000 });
  const out = run.stdout.trim();
  return run.exitCode === 0 && out !== "" ? out : null;
}

/** Splits one segment into words, honouring quotes. Good enough to read flags and paths. */
function tokenize(text) {
  const words = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    words.push(m[1] ?? m[2] ?? m[3]);
  }
  return words;
}

// ---- Measuring the blast radius -------------------------------------------

/** { summary, lines, note } for the pane. Never throws: a failed read is said, not hidden. */
async function measure($, risk, cwd) {
  try {
    if (risk.kind === "rm") {
      return await measureRm($, risk, cwd);
    }
    if (risk.kind === "find-delete") {
      return await measureFind($, risk, cwd);
    }
    if (risk.kind === "opaque") {
      return { summary: `${risk.label}: not measured`, lines: [], note: risk.note };
    }
    if (risk.kind === "migrate") {
      return await measureMigrations($, risk, cwd);
    }
    return await measureGit($, risk, cwd);
  } catch (error) {
    return { summary: `${risk.label} (could not measure it)`, lines: [], note: `Could not measure: ${String(error?.message ?? error).slice(0, 200)}` };
  }
}

// The paths are passed to bash as arguments, never as source, so nothing in
// them runs. compgen -G expands a glob without command substitution.
const RM_SCRIPT = `
shopt -s nullglob dotglob
paths=()
for p in "$@"; do
  case "$p" in "~"|"~/"*) p="$HOME\${p#\\~}";; esac
  if [[ "$p" == *[*?[]* ]]; then
    while IFS= read -r m; do paths+=("$m"); done < <(compgen -G "$p")
  elif [[ -e "$p" || -L "$p" ]]; then
    paths+=("$p")
  fi
done
if (( \${#paths[@]} == 0 )); then echo "0 0 0"; exit 0; fi
# A relative path gets ./ in front, so find never reads a name like -delete as an action.
for i in "\${!paths[@]}"; do case "\${paths[$i]}" in /*) ;; *) paths[$i]="./\${paths[$i]}";; esac; done
files=$(find "\${paths[@]}" \\( -type f -o -type l \\) 2>/dev/null | wc -l | tr -d ' ')
kb=$(du -skc "\${paths[@]}" 2>/dev/null | tail -n1 | cut -f1)
echo "$files $(( \${kb:-0} * 1024 )) \${#paths[@]}"
find "\${paths[@]}" \\( -type f -o -type l \\) 2>/dev/null | head -n ${LIST_MAX}
`;

// What find would delete: the same find with -delete swapped for -print. The
// arguments reach bash as arguments, never as source, and -exec and friends
// were ruled out in classifySegment. Each one is sent as "x" plus its hex, because
// Git Bash on Windows expands a wildcard like *.tmp in its own arguments before
// the script runs, and find has to see the pattern itself.
const FIND_SCRIPT = `
args=()
for h in "$@"; do
  h=\${h#x}; a=""
  for ((i = 0; i < \${#h}; i += 2)); do printf -v c "\\\\x\${h:i:2}"; a+=$c; done
  args+=("$a")
done
list=$(find "\${args[@]}" -print 2>/dev/null)
if [[ -z "$list" ]]; then echo 0; else printf '%s\\n' "$list" | wc -l | tr -d ' '; printf '%s\\n' "$list" | head -n ${LIST_MAX}; fi
`;

async function measureFind($, risk, cwd) {
  const hex = (text) => Array.from(unescape(encodeURIComponent(text)), (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  const encoded = risk.args.filter((a) => a !== "-delete").map((a) => `x${hex(a)}`);
  const run = await $.process.run(["bash", "-c", FIND_SCRIPT, "blast-radius", ...encoded], { cwd, timeoutMs: 15000 });
  const [head, ...rest] = run.stdout.split("\n").filter((l) => l !== "");
  const found = Number(head ?? 0);
  if (!found) {
    return { summary: "find -delete: nothing matches", lines: [], note: "Nothing would be deleted." };
  }
  return {
    summary: `delete ${found} ${found === 1 ? "path" : "paths"}`,
    lines: rest.map((l) => l.replace(/^\.\//, "")),
    more: Math.max(0, found - rest.length),
    note: "Counted by running the same find with -print.",
  };
}

async function measureRm($, risk, cwd) {
  const verb = risk.verb ?? "delete";
  if (risk.targets.length === 0) {
    return { summary: `${risk.label} with no paths`, lines: [], note: "No paths to expand." };
  }
  const run = await $.process.run(["bash", "-c", RM_SCRIPT, "blast-radius", ...risk.targets], { cwd, timeoutMs: 15000 });
  const [head, ...rest] = run.stdout.split("\n").filter((l) => l !== "");
  const [files, bytes, found] = (head ?? "0 0 0").split(" ").map(Number);
  if (!found) {
    return { summary: `${verb} nothing: no file matches ${risk.targets.join(" ")}`, lines: [], note: `The paths don't exist, so ${risk.label} has nothing to touch.` };
  }
  if (!files) {
    return { summary: `${verb} ${found} ${found === 1 ? "path" : "paths"} with no files in ${found === 1 ? "it" : "them"}`, lines: [], note: `Paths: ${risk.targets.join(" ")}` };
  }
  return {
    summary: `${verb} ${files} ${files === 1 ? "file" : "files"} (about ${size(bytes)})`,
    lines: rest.map((l) => l.replace(/^\.\//, "")),
    more: Math.max(0, files - rest.length),
    note: `Paths: ${risk.targets.join(" ")}`,
  };
}

async function measureGit($, risk, cwd) {
  if (risk.kind === "git-push-force") {
    return await measurePush($, risk, cwd);
  }
  if (risk.kind === "git-clean") {
    const flags = [];
    const paths = [];
    for (let i = 0; i < risk.args.length; i += 1) {
      const a = risk.args[i];
      if (a === "--") {
        paths.push(...risk.args.slice(i + 1));
        break;
      }
      if (a === "-e" || a === "--exclude") {
        flags.push(a, risk.args[i + 1] ?? "");
        i += 1;
      } else if (a.startsWith("--exclude=") || /^-e./.test(a)) {
        flags.push(a);
      } else if (/^-[a-zA-Z]+$/.test(a)) {
        const kept = a.replace(/[finq]/g, ""); // -n is added below; -f, -i and -q would change the dry run
        if (kept !== "-") {
          flags.push(kept);
        }
      } else if (!a.startsWith("-")) {
        paths.push(a);
      }
    }
    const run = await $.process.run(["git", "clean", "-n", ...flags, "--", ...paths], { cwd, timeoutMs: 15000 });
    if (run.exitCode !== 0) {
      return { summary: "git clean (could not dry-run it)", lines: [], note: run.stderr.trim().slice(0, 200) };
    }
    const gone = run.stdout.split("\n").filter((l) => l.startsWith("Would remove ")).map((l) => l.slice(13));
    return {
      summary: gone.length === 0 ? "remove nothing: no untracked files match" : `remove ${gone.length} untracked ${gone.length === 1 ? "path" : "paths"}`,
      lines: gone.slice(0, LIST_MAX),
      more: Math.max(0, gone.length - LIST_MAX),
      note: "From git clean -n. Untracked files are not in git, so they can't be recovered.",
    };
  }
  const status = await $.process.run(["git", "status", "--porcelain"], { cwd, timeoutMs: 15000 });
  if (status.exitCode !== 0) {
    return { summary: `${risk.label} (not a git repo here?)`, lines: [], note: status.stderr.trim().slice(0, 200) };
  }
  const rows = status.stdout.split("\n").filter((l) => l.length > 3 && !l.startsWith("??"));
  // reset --hard drops staged and unstaged changes; checkout -- . drops unstaged ones.
  const lost = risk.kind === "git-reset" ? rows : rows.filter((l) => l[1] !== " ");
  const stat = await $.process.run(["git", "diff", "--shortstat", risk.kind === "git-reset" ? "HEAD" : "--"], { cwd, timeoutMs: 15000 });
  return {
    summary: lost.length === 0 ? "discard nothing: no uncommitted changes" : `discard uncommitted changes in ${lost.length} ${lost.length === 1 ? "file" : "files"}`,
    lines: lost.slice(0, LIST_MAX).map((l) => `${l.slice(0, 2)} ${l.slice(3)}`),
    more: Math.max(0, lost.length - LIST_MAX),
    note: stat.stdout.trim() !== "" ? `${stat.stdout.trim()}. Uncommitted changes can't be recovered.` : "From git status --porcelain.",
  };
}

async function measurePush($, risk, cwd) {
  const positional = risk.args.filter((a) => !a.startsWith("-"));
  const remote = positional[0] ?? "origin";
  // A refspec is src:dst. With no colon, the local branch of the same name is pushed.
  const spec = (positional[1] ?? "").replace(/^\+/, "");
  let [source, branch] = spec.includes(":") ? spec.split(":") : [spec, spec];
  branch = (branch ?? "").replace(/^refs\/heads\//, "");
  if (!branch) {
    const head = await $.process.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 10000 });
    branch = head.stdout.trim();
    source = "HEAD";
  } else if (branch === "HEAD") {
    // `git push origin HEAD` pushes the current branch to its namesake.
    const head = await $.process.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 10000 });
    branch = head.stdout.trim();
    source = "HEAD";
  }
  source = source || "HEAD";
  const ref = `${remote}/${branch}`;
  const known = await $.process.run(["git", "rev-parse", "--verify", "--quiet", ref], { cwd, timeoutMs: 10000 });
  if (known.exitCode !== 0) {
    return { summary: `force-push to ${ref}`, lines: [], note: `No local copy of ${ref}, so I can't tell which commits the push would drop. Run git fetch first.` };
  }
  const log = await $.process.run(["git", "log", "--oneline", "--no-decorate", `${source}..${ref}`], { cwd, timeoutMs: 15000 });
  const dropped = log.stdout.split("\n").filter((l) => l !== "");
  return {
    summary: dropped.length === 0 ? `force-push to ${ref}: drops no commits` : `force-push to ${ref}: drops ${dropped.length} ${dropped.length === 1 ? "commit" : "commits"}`,
    lines: dropped.slice(0, LIST_MAX),
    more: Math.max(0, dropped.length - LIST_MAX),
    note: `Commits on ${ref} that ${source} doesn't have, as of the last fetch.`,
  };
}

const MIGRATION_LISTERS = {
  django: { argv: ["python3", "manage.py", "showmigrations", "--plan"], pending: (l) => l.startsWith("[ ]"), strip: (l) => l.slice(4) },
  alembic: { argv: ["alembic", "history", "-r", "current:head"], pending: (l) => l.includes("->"), strip: (l) => l },
  rails: { argv: ["bin/rails", "db:migrate:status"], pending: (l) => /^\s*down\b/.test(l), strip: (l) => l.trim() },
  prisma: { argv: ["npx", "--no-install", "prisma", "migrate", "status"], pending: (l) => /^\s{2}\S/.test(l), strip: (l) => l.trim() },
};

async function measureMigrations($, risk, cwd) {
  const lister = MIGRATION_LISTERS[risk.tool];
  if (lister === undefined) {
    return { summary: "run migrations", lines: [], note: "I can't list the pending migrations for this tool, so the list is not shown." };
  }
  let run;
  try {
    run = await $.process.run(lister.argv, { cwd, timeoutMs: 20000 });
  } catch (error) {
    run = { exitCode: -1, stdout: "", stderr: String(error?.message ?? error) };
  }
  if (run.exitCode !== 0) {
    return { summary: `run ${risk.label}`, lines: [], note: `Couldn't list pending migrations (${lister.argv.join(" ")} failed).` };
  }
  const pending = run.stdout.split("\n").filter(lister.pending).map(lister.strip);
  return {
    summary: pending.length === 0 ? `run ${risk.label}: nothing pending` : `apply ${pending.length} pending ${pending.length === 1 ? "migration" : "migrations"}`,
    lines: pending.slice(0, LIST_MAX),
    more: Math.max(0, pending.length - LIST_MAX),
    note: `From ${lister.argv.join(" ")}.`,
  };
}

function size(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${bytes || 0} B`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = -1;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

// ---- The engine stand-in ---------------------------------------------------

// Git Bash, never WSL's bash.exe in System32: the scripts above use its find,
// du and compgen, and the paths they get are Windows paths.
function findBash() {
  if (process.platform !== "win32") return "bash";
  const candidates = [];
  const where = spawnSync("where", ["bash"], { encoding: "utf8", windowsHide: true });
  if (where.status === 0) candidates.push(...where.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  const exec = spawnSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true });
  if (exec.status === 0) candidates.push(path.resolve(exec.stdout.trim(), "..", "..", "..", "bin", "bash.exe"));
  for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")]) {
    if (base) candidates.push(path.join(base, "Git", "bin", "bash.exe"));
  }
  return candidates.find((c) => !/[\\/]system32[\\/]/i.test(c) && fs.existsSync(c)) ?? "bash";
}

let bash = null;

export const $ = {
  process: {
    async run(argv, { cwd, timeoutMs = 15000 } = {}) {
      let [cmd, ...args] = argv;
      const win = process.platform === "win32";
      bash ??= findBash();
      // resolveDir answers with Git Bash's own path (/c/..., /tmp/...); Windows needs C:\...
      if (win && cwd && cwd.startsWith("/")) {
        const w = spawnSync(bash, ["-c", 'cygpath -w "$1"', "cygpath", cwd], { encoding: "utf8", windowsHide: true });
        if (w.status === 0 && w.stdout.trim()) cwd = w.stdout.trim();
      }
      let shell = false;
      if (cmd === "bash") {
        cmd = bash;
      } else if (win && cmd !== "git") {
        shell = true;
        // npx, python3 and bin/rails resolve through cmd on Windows; their arguments are fixed words.
        cmd = [cmd, ...args].join(" ");
        args = [];
      }
      const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: timeoutMs, windowsHide: true, shell });
      if (r.error && r.status === null) throw r.error;
      return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.status ?? -1 };
    },
  },
};

// ---- The hook --------------------------------------------------------------

/** The report as the text of the CLI's approval prompt. */
export function reasonText(command, risk, report) {
  const lines = [`⚠ Blast Radius · ${risk.label}`, `Command  ${command}`, `Would    ${report.summary}`];
  for (const line of report.lines) lines.push(`  ${line}`);
  if (report.more) lines.push(`  + ${report.more} more`);
  if (report.note) lines.push(report.note);
  lines.push("Approve = Proceed, Deny = Cancel. The agent is waiting on your answer; a cancelled command is not retried unless the user asks.");
  return lines.join("\n");
}

export async function decide(input) {
  const args = input?.toolCall?.args ?? {};
  const command = String(args.CommandLine ?? args.command ?? "");
  const risk = classify(command);
  if (risk === null) {
    return { decision: "ask" }; // not risky: agy's own permission check decides, as next(e) did
  }
  try {
    // Measure where the command will run: the agent's folder, moved by any
    // `cd dir &&` or `git -C dir` earlier in the same command line.
    const sessionCwd = String(args.Cwd || input.cwd || process.cwd());
    const cwd = risk.dir ? await resolveDir($, sessionCwd, risk.dir) : sessionCwd;
    const report = cwd === null
      ? { summary: `${risk.label} in ${risk.dir}`, lines: [], note: `Couldn't find the folder ${risk.dir}, so I couldn't measure what this would change.` }
      : await measure($, risk, cwd);
    return { decision: "force_ask", reason: reasonText(command, risk, report) };
  } catch (error) {
    // Anything unexpected refuses the command, as the original did.
    return {
      decision: "deny",
      reason: `Blast Radius held this command and did not run it: Blast Radius hit an error while holding it (${String(error?.message ?? error).slice(0, 200)}). It would have: ${risk.label}. Do not retry it unless the user asks you to.`,
    };
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  let input = {};
  try {
    input = JSON.parse(raw || "{}");
  } catch {}
  process.stdout.write(JSON.stringify(await decide(input)));
}

export { classify, measureFind, measure };
