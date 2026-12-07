import { exec, readTextFile } from "herdr";
import { gitStatus } from "./appearance.js";

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

function gitRead(args, cwd, on) {
  return exec("git", [...READ, ...args], { cwd, on });
}

export async function discoverRepos(root, on) {
  if (!root) return [];
  const script =
    'root="$1"; ' +
    'find "$root" -maxdepth 4 ' +
    '\\( -name node_modules -o -name .cache -o -name target -o -name dist -o -name build -o -name .venv -o -name .git \\) ' +
    '-prune -o -name .git -print 2>/dev/null; ' +
    'find "$root" -maxdepth 4 ' +
    '\\( -name node_modules -o -name .cache -o -name target -o -name dist -o -name build -o -name .venv \\) ' +
    '-prune -o -name .git -print 2>/dev/null';
  // Clean single-pass find: prune heavy dirs, print .git (file or dir) and prune descending into .git
  const findScript =
    'root="$1"; ' +
    'find "$root" -maxdepth 4 ' +
    '\\( -name node_modules -o -name .cache -o -name target -o -name dist -o -name build -o -name .venv \\) -prune -o ' +
    '\\( -name .git -print -prune \\) 2>/dev/null | head -n 40';
  const r = await exec("sh", ["-c", findScript, "gitfind", root], { on }).catch(() => null);
  const paths = new Set();
  if (r?.code === 0) {
    for (const line of r.stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const repoDir = trimmed.endsWith("/.git") ? trimmed.slice(0, -5) : trimmed === ".git" ? root : null;
      if (repoDir) paths.add(repoDir);
    }
  }
  if (paths.size === 0) {
    const top = await gitRead(["rev-parse", "--show-toplevel"], root, on).catch(() => null);
    if (top?.code === 0 && top.stdout.trim()) paths.add(top.stdout.trim());
  }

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
      const rel = repoPath === root ? "." : repoPath.startsWith(root + "/") ? repoPath.slice(root.length + 1) : repoPath;
      const name = repoPath.split(/[\\/]/).pop() || repoPath;
      return { path: repoPath, relPath: rel, name, branch, count: entries.length };
    })
  );
  return repos;
}

export async function loadRepoStatus(repoPath, on) {
  const [branchRes, statusRes] = await Promise.all([
    gitRead(["symbolic-ref", "--short", "-q", "HEAD"], repoPath, on).catch(() => null),
    gitRead(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], repoPath, on),
  ]);
  let branch = branchRes?.code === 0 ? branchRes.stdout.trim() : "";
  if (!branch) {
    const headRes = await gitRead(["rev-parse", "--short", "HEAD"], repoPath, on).catch(() => null);
    branch = headRes?.code === 0 ? headRes.stdout.trim() : "HEAD";
  }
  const files = [];
  if (statusRes?.code === 0) {
    for (const entry of statusRes.stdout.split("\0").filter(Boolean).slice(0, 1000)) {
      const xy = entry.slice(0, 2);
      const path = entry.slice(3);
      if (!path) continue;
      const x = xy[0], y = xy[1];
      files.push({
        path,
        xy,
        status: gitStatus(xy),
        staged: x !== " " && x !== "?",
        unstaged: y !== " " || xy === "??",
      });
    }
  }
  return { branch, files };
}

export async function loadFileDiff(repoPath, filePath, xy, on) {
  if (xy === "??") {
    const text = await readTextFile(`${repoPath}/${filePath}`, { on }).catch(() => null);
    if (text === null) return ["(Cannot read untracked file)"];
    if (text.includes("\0")) return ["Binary untracked file"];
    return text.split("\n").slice(0, 800).map(line => `+${line}`);
  }
  const head = await gitRead(["rev-parse", "--verify", "HEAD"], repoPath, on).catch(() => null);
  const hasHead = head?.code === 0;
  const args = hasHead
    ? ["diff", "HEAD", "--no-ext-diff", "--no-textconv", "--no-color", "--", filePath]
    : ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "--", filePath];
  const r = await gitRead(args, repoPath, on).catch(() => null);
  if (!r || r.code !== 0) return ["(No diff available)"];
  const lines = r.stdout.split("\n");
  const start = lines.findIndex(l => l.startsWith("@@"));
  const body = start >= 0 ? lines.slice(start) : lines;
  return body.slice(0, 1000).map(l => (l.length > 2000 ? l.slice(0, 2000) + "…" : l));
}

export async function gitStage(repoPath, filePath, on) {
  const r = await exec("git", ["add", "--", filePath], { cwd: repoPath, on });
  if (r.code !== 0) throw new Error(r.stderr || "git add failed");
}

export async function gitUnstage(repoPath, filePath, on) {
  const head = await gitRead(["rev-parse", "--verify", "HEAD"], repoPath, on).catch(() => null);
  const args = head?.code === 0 ? ["reset", "HEAD", "--", filePath] : ["rm", "--cached", "--", filePath];
  const r = await exec("git", args, { cwd: repoPath, on });
  if (r.code !== 0) throw new Error(r.stderr || "git unstage failed");
}

export async function gitDiscard(repoPath, filePath, xy, on) {
  if (xy === "??") {
    const r = await exec("sh", ["-c", 'rm -rf -- "$1"', "rm", `${repoPath}/${filePath}`], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Failed to remove untracked file");
    return;
  }
  const r = await exec("git", ["checkout", "HEAD", "--", filePath], { cwd: repoPath, on });
  if (r.code !== 0) throw new Error(r.stderr || "git checkout failed");
}
