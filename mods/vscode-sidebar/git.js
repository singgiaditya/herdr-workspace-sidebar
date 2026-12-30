import { exec } from "herdr";
import { gitStatus } from "./appearance.js";
import { isWindowsPath, normPath } from "./fs.js";

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

function gitRead(args, cwd, on) {
  return exec("git", [...READ, ...args], { cwd, on });
}

export async function discoverRepos(root, on) {
  if (!root) return [];
  const paths = new Set();
  if (isWindowsPath(root)) {
    const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const psScript =
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
      `$root = (${psQuote(root)}).TrimEnd('\\','/'); ` +
      `$skip = @('node_modules','.cache','target','dist','build','.venv'); ` +
      `$found = New-Object System.Collections.Generic.List[string]; ` +
      `$stack = New-Object System.Collections.Generic.Stack[object]; $stack.Push(@{ p = $root; d = 0 }); ` +
      `while ($stack.Count -gt 0 -and $found.Count -lt 40) { ` +
      `  $cur = $stack.Pop(); ` +
      `  $gitPath = Join-Path $cur.p '.git'; ` +
      `  if (Test-Path -LiteralPath $gitPath) { $found.Add($gitPath); continue }; ` +
      `  if ($cur.d -ge 4) { continue }; ` +
      `  foreach ($dir in (Get-ChildItem -LiteralPath $cur.p -Directory -Force -ErrorAction SilentlyContinue)) { ` +
      `    if ($skip -notcontains $dir.Name -and -not ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $stack.Push(@{ p = $dir.FullName; d = $cur.d + 1 }) } ` +
      `  } ` +
      `}; ` +
      `$found -join "\`n"`;
    const r = await exec("powershell", ["-NoProfile", "-Command", psScript], { on }).catch(() => null);
    if (r?.code === 0) {
      for (const line of r.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const n = normPath(trimmed);
        const repoDir = n.endsWith("/.git") ? n.slice(0, -5) : n === ".git" ? normPath(root) : null;
        if (repoDir) paths.add(repoDir);
      }
    }
  } else {
    // Clean single-pass find: prune heavy dirs, print .git (file or dir) and prune descending into .git
    const findScript =
      'root="$1"; ' +
      'find "$root" -maxdepth 4 ' +
      '\\( -name node_modules -o -name .cache -o -name target -o -name dist -o -name build -o -name .venv \\) -prune -o ' +
      '\\( -name .git -print -prune \\) 2>/dev/null | head -n 40';
    const r = await exec("sh", ["-c", findScript, "gitfind", root], { on }).catch(() => null);
    if (r?.code === 0) {
      for (const line of r.stdout.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const repoDir = trimmed.endsWith("/.git") ? trimmed.slice(0, -5) : trimmed === ".git" ? root : null;
        if (repoDir) paths.add(repoDir);
      }
    }
  }
  if (paths.size === 0) {
    const top = await gitRead(["rev-parse", "--show-toplevel"], root, on).catch(() => null);
    if (top?.code === 0 && top.stdout.trim()) paths.add(normPath(top.stdout.trim()));
  }

  const normRoot = normPath(root);
  const repos = await Promise.all(
    [...paths].sort().map(async (repoPath) => {
      const [branchRes, statusRes] = await Promise.all([
        gitRead(["symbolic-ref", "--short", "-q", "HEAD"], repoPath, on).catch(() => null),
        gitRead(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal"], repoPath, on).catch(() => null),
      ]);
      let branch = branchRes?.code === 0 ? branchRes.stdout.trim() : "";
      if (!branch) {
        const headRes = await gitRead(["rev-parse", "--short", "HEAD"], repoPath, on).catch(() => null);
        branch = headRes?.code === 0 ? headRes.stdout.trim() : "HEAD";
      }
      const entries = statusRes?.code === 0 ? statusRes.stdout.split("\0").filter(Boolean) : [];
      const normRepo = normPath(repoPath);
      const rel = normRepo === normRoot ? "." : normRepo.startsWith(normRoot + "/") ? normRepo.slice(normRoot.length + 1) : repoPath;
      const name = normRepo.split("/").pop() || repoPath;
      return { path: repoPath, relPath: rel, name, branch, count: entries.length };
    })
  );
  return repos;
}

const MAX_FILES = 1000;

/** The working tree as VS Code groups it: merge conflicts, staged changes, then everything else. */
export async function loadRepoStatus(repoPath, on) {
  const [branchRes, statusRes] = await Promise.all([
    gitRead(["symbolic-ref", "--short", "-q", "HEAD"], repoPath, on).catch(() => null),
    gitRead(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], repoPath, on),
  ]);
  if (statusRes.code !== 0) throw new Error(statusRes.stderr || "git status failed");
  let branch = branchRes?.code === 0 ? branchRes.stdout.trim() : "";
  if (!branch) {
    const headRes = await gitRead(["rev-parse", "--short", "HEAD"], repoPath, on).catch(() => null);
    branch = headRes?.code === 0 ? headRes.stdout.trim() : "HEAD";
  }
  const groups = { merge: [], staged: [], changes: [] };
  const entries = statusRes.stdout.split("\0").filter(Boolean);
  for (const entry of entries.slice(0, MAX_FILES)) {
    const xy = entry.slice(0, 2), path = entry.slice(3), [x, y] = xy;
    if (!path) continue;
    if (xy === "??") groups.changes.push({ path, section: "changes", letter: "U" });
    else if (gitStatus(xy) === "U") groups.merge.push({ path, section: "merge", letter: "!" });
    else {
      // A partly staged file is listed in both groups, each with its own diff.
      if (x !== " ") groups.staged.push({ path, section: "staged", letter: x });
      if (y !== " ") groups.changes.push({ path, section: "changes", letter: y });
    }
  }
  return { branch, groups, limited: entries.length > MAX_FILES };
}

/** Raw diff with the whole file as context, so the view can fold and unfold unchanged lines. */
export async function loadDiff(repoPath, file, on) {
  const flags = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--unified=1000000"];
  const untracked = file.section === "changes" && file.letter === "U";
  const range = file.section === "staged" ? ["--cached"] : file.section === "merge" ? ["HEAD"] : [];
  const args = untracked
    ? ["diff", "--no-index", ...flags, "--", "/dev/null", file.path]
    : ["--literal-pathspecs", "diff", ...range, ...flags, "--", file.path];
  const r = await gitRead(args, repoPath, on);
  // --no-index exits 1 when the files differ.
  if (r.code !== 0 && !(untracked && r.code === 1 && r.stdout)) throw new Error(r.stderr || "git diff failed");
  return r.stdout;
}

// Paths come from git status: a name like "[id].tsx" must not act as a pattern.
async function gitWrite(args, repoPath, on, timeout) {
  const r = await exec("git", ["--literal-pathspecs", ...args], { cwd: repoPath, on, ...(timeout ? { timeout } : {}) });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `git ${args[0]} failed`);
}

export async function gitStage(repoPath, paths, on) {
  await gitWrite(["add", "-A", "--", ...paths], repoPath, on);
}

export async function gitUnstage(repoPath, paths, on) {
  const head = await gitRead(["rev-parse", "--verify", "HEAD"], repoPath, on).catch(() => null);
  await gitWrite(head?.code === 0 ? ["reset", "-q", "HEAD", "--", ...paths] : ["rm", "-r", "-q", "--cached", "--", ...paths], repoPath, on);
}

/** Drops unstaged changes only: tracked files go back to the index, untracked files are deleted. */
export async function gitDiscard(repoPath, files, on) {
  const fresh = files.filter(f => f.letter === "U").map(f => f.path);
  const tracked = files.filter(f => f.letter !== "U").map(f => f.path);
  if (tracked.length) await gitWrite(["checkout", "-q", "--", ...tracked], repoPath, on);
  if (fresh.length) await gitWrite(["clean", "-f", "-q", "--", ...fresh], repoPath, on);
}

export async function gitCommit(repoPath, message, all, on) {
  if (all) await gitWrite(["add", "-A"], repoPath, on);
  // Hooks and signing can take a while.
  await gitWrite(["commit", "-q", "-m", message], repoPath, on, 600000);
}
