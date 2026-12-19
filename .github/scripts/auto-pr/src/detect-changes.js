import { execFileSync } from "child_process";
import SimpleGit from "simple-git";
import { isDirectRun, isLocal, ROOT, setOutput } from "./helpers.js";

const git = SimpleGit(ROOT);

// ============================================================
// 识别 main 已经同步过的 upstream 改动
//
// 背景：main 上可能已经有社区 PR 小范围翻译了同样的上游改动。如果只比较
// sync 与 upstream，这些改动会被再次翻译并以不同措辞覆盖 main，旧 sync 上的
// 译文还会反向改掉 main 上更新的修复。
//
// 判定方法（只依赖 git 数据，确定性、不调用 AI）：
//   1. U0 = merge-base(main, upstream)，即上一次同步到的 upstream 位置。
//   2. M0 = merge-base(main, sync)，即 sync 上一次并入 main 的位置。
//   3. upstream 从 U0 到 upstream 的每个 hunk，都能在 main 从 M0 到 main 的
//      改动中找到行范围重叠、且覆盖行数不少于 upstream hunk 的改动。
//   4. 行号重叠只是提示，不能直接当结论：中文版可能有额外前言等导致行号偏移，
//      也可能 main 只同步了同一个 hunk 里的一部分改动。只有再确认下面任一情况
//      才真正剔除：
//        - git merge main×upstream 在该文件上真的冲突（两边改的是同一处，
//          保留 main 版本的译文即可）；
//        - git 能干净合并，且合并结果和 main 的内容完全一致（没有新内容要翻译）。
//      否则走正常合并/翻译流程，避免把 git 已干净合并的新改动恢复掉。
//   5. 只要有一个 upstream hunk 没有满足第 3 步，这个文件不参与剔除。
// ============================================================

function gitRaw(args) {
  return execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
}

/**
 * 解析 `git diff -U0` 输出中的 hunk 头，返回新文件一侧的行范围（1-based，闭区间）。
 * 纯删除的 hunk（新侧 count=0）用 newStart 作为单点范围，表示删除发生在该位置。
 * @param {string} diffText
 * @returns {[number, number][]}
 */
export function parseUnifiedHunkRanges(diffText) {
  const ranges = [];
  for (const line of diffText.split("\n")) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) continue;
    const start = Number(match[3]);
    const count = match[4] === undefined ? 1 : Number(match[4]);
    if (count === 0) {
      ranges.push([Math.max(start, 1), Math.max(start, 1)]);
    } else {
      ranges.push([start, start + count - 1]);
    }
  }
  return ranges;
}

export function rangesOverlap(a, b) {
  return a[0] <= b[1] && b[0] <= a[1];
}

/**
 * upstream 的每个 hunk 是否都能在 main 的改动中找到对应：
 * 有行范围重叠，且 main 的 hunk 改动范围不比 upstream 的 hunk 小。
 * 只要求"有重叠"会把 main 只改了一行的区域当成覆盖了 upstream 改多行的 hunk；
 * 这里要求 main 的改动范围至少覆盖同样多的行，范围不足时走正常合并/翻译。
 */
export function isFileCoveredByMain(upstreamRanges, mainRanges) {
  if (upstreamRanges.length === 0) return false;
  return upstreamRanges.every((upstreamRange) => {
    const upstreamLength = upstreamRange[1] - upstreamRange[0] + 1;
    return mainRanges.some(
      (mainRange) =>
        rangesOverlap(upstreamRange, mainRange) &&
        mainRange[1] - mainRange[0] + 1 >= upstreamLength,
    );
  });
}

function getChangedFiles(fromRef, toRef) {
  return gitRaw(["diff", "--name-only", "--diff-filter=ACMR", fromRef, toRef])
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function getHunkRanges(baseRef, targetRef, file) {
  return parseUnifiedHunkRanges(gitRaw(["diff", "-U0", "--no-color", baseRef, targetRef, "--", file]));
}

function getLastCommitForFile(mainRef, file) {
  try {
    return gitRaw(["log", "-1", "--format=%H", mainRef, "--", file]).trim();
  } catch {
    return "";
  }
}

// 取 main 上覆盖这些行的提交：用于在 PR 正文里链接「已在 main 同步」的提交。
function getCoveringMainCommits(mainRef, file, mainRanges) {
  const commits = new Set();
  for (const [start, end] of mainRanges) {
    const output = gitRaw(["blame", "--line-porcelain", "-L", `${start},${end}`, mainRef, "--", file]);
    for (const line of output.split("\n")) {
      const match = /^([0-9a-f]{40}) \d+ \d+(?: \d+)?$/.exec(line);
      if (match) commits.add(match[1]);
    }
  }
  return [...commits];
}

// 只在内存中的 merge 预览（不改 worktree）：
// - conflictedFiles：main 与 upstream 真正产生冲突的文件；
// - tree：无冲突文件合并后的树。可用来确认"干净合并后内容是否已经和 main 相同"。
// 行号重叠只是提示，不能再把 git 自己都能干净合并的新改动当作"已同步"。
function getMergePreview(mainRef, upstreamRef) {
  let stdout;
  try {
    stdout = gitRaw(["merge-tree", "--write-tree", "--name-only", mainRef, upstreamRef]);
  } catch (err) {
    // merge-tree 有冲突时退出码为 1，但 stdout 里仍有树和冲突文件清单
    if (err.status !== 1 || typeof err.stdout !== "string") throw err;
    stdout = err.stdout;
  }

  const lines = stdout.split("\n");
  const tree = (lines[0] || "").trim();
  const conflictedFiles = new Set();
  for (const line of lines.slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) break;
    conflictedFiles.add(trimmed);
  }
  return { tree, conflictedFiles };
}

function hasSameBlobInMerge(mergeTree, mainRef, file) {
  try {
    const mergedBlob = gitRaw(["rev-parse", `${mergeTree}:${file}`]).trim();
    const mainBlob = gitRaw(["rev-parse", `${mainRef}:${file}`]).trim();
    return mergedBlob === mainBlob;
  } catch {
    return false;
  }
}

/**
 * 找出 upstream 相对上次同步有改动、且 main 已经同步过的文件。
 *
 * @param {object} options
 * @param {string} options.mainRef         最新的 main（CI 下为 origin/main）
 * @param {string} options.upstreamRef     upstream 分支引用
 * @param {string} options.previousSyncRef sync 上一次并入 main 时的引用（origin/sync）
 * @returns {{ file: string, commits: string[] }[]}
 *   已由 main 同步过、应从本次 sync 变更中剔除的文件，以及对应的 main 提交（完整 hash）
 */
export function findAlreadySyncedFiles({ mainRef, upstreamRef, previousSyncRef }) {
  const upstreamBase = gitRaw(["merge-base", mainRef, upstreamRef]).trim();
  const mainBase = gitRaw(["merge-base", mainRef, previousSyncRef]).trim();
  if (!upstreamBase || !mainBase) return [];

  const upstreamFiles = getChangedFiles(upstreamBase, upstreamRef);
  if (upstreamFiles.length === 0) return [];

  const mainFiles = new Set(getChangedFiles(mainBase, mainRef));
  const upstreamChangedManifests = upstreamFiles.some(
    (file) => file === "package.json" || file === "pnpm-workspace.yaml",
  );
  const mergePreview = getMergePreview(mainRef, upstreamRef);

  const covered = [];
  for (const file of upstreamFiles) {
    // lockfile 只是上游自己的 dependabot 升级，而 main 也已经独立升级过依赖，
    // 直接采用 upstream 的 lockfile 会把 main 上更新的版本降级回去。
    // 只有上游同时改了 manifest（可能新增/移除依赖）时才按普通文件处理。
    if (file === "pnpm-lock.yaml" && !upstreamChangedManifests && mainFiles.has(file)) {
      const commit = getLastCommitForFile(mainRef, file);
      covered.push({ file, commits: commit ? [commit] : [] });
      continue;
    }

    if (!mainFiles.has(file)) continue;

    const upstreamRanges = getHunkRanges(upstreamBase, upstreamRef, file);
    const mainRanges = getHunkRanges(mainBase, mainRef, file);
    if (!isFileCoveredByMain(upstreamRanges, mainRanges)) continue;

    // 行号范围匹配只是提示。只有两种情况才能确认：
    // 1) git merge 在这里真的冲突（说明两边改的是同一处，保留 main 的译文即可）；
    // 2) git 能干净合并，且合并结果里这个文件和 main 完全一致（没有新内容要翻译）。
    // 否则（例如两边在不同行上改动、行号因中文前言偏移而巧合重叠）走正常合并/翻译流程。
    if (
      !mergePreview.conflictedFiles.has(file) &&
      !hasSameBlobInMerge(mergePreview.tree, mainRef, file)
    ) {
      continue;
    }

    const overlappingMainRanges = mainRanges.filter((mainRange) =>
      upstreamRanges.some((upstreamRange) => rangesOverlap(upstreamRange, mainRange)),
    );
    let commits = getCoveringMainCommits(mainRef, file, overlappingMainRanges);
    if (commits.length === 0) {
      const commit = getLastCommitForFile(mainRef, file);
      if (commit) commits = [commit];
    }
    covered.push({ file, commits });
  }

  return covered;
}

export async function detectChanges({
  upstreamBranch = process.env.UPSTREAM_BRANCH || "upstream",
  syncBranch = process.env.SYNC_BRANCH || "sync",
} = {}) {
  if (!isLocal()) {
    await git.fetch("origin");
  }

  // 调用方（prepare）会先把 HEAD 重置到最新 main 再合并 upstream，
  // 所以这里始终以当前 HEAD 作为 sync 基线。scheduled 只读检测时 HEAD 是 main。
  // 注意不能再用 origin/sync：它可能还停留在上一次（甚至已合并的）旧提交上，
  // 且中文 sync 与英文 upstream 的整体 diff 会把所有已翻译文件都误报为变更。
  const upstreamRef = `origin/${upstreamBranch}`;
  const syncRef = "HEAD";

  // Get upstream hash
  const upstreamHash = (await git.raw(["rev-parse", "--short", upstreamRef])).trim();
  console.log(`Upstream hash: ${upstreamHash}`);

  // Check if there are upstream commits not yet in sync
  const behind = (
    await git.raw([
      "rev-list",
      "--count",
      `${syncRef}..${upstreamRef}`,
    ])
  ).trim();

  if (behind === "0") {
    console.log("Sync branch is up to date with upstream. No changes.");
    return {
      merge_result: "no_changes",
      changed_files: "",
      upstream_hash: upstreamHash,
      upstream_behind_count: 0,
    };
  }

  console.log(`Upstream has ${behind} new commit(s) not in sync.`);

  // Detect changed .md files between sync and upstream (read-only).
  // 三点 diff：只列出 upstream 相对共同祖先实际改动的文件，
  // 而不是把 sync 中文版和 upstream 英文版的全部差异都算进来。
  const diff = await git.diff([
    "--name-only",
    "--diff-filter=ACMR",
    `${syncRef}...${upstreamRef}`,
    "--",
    "src/**/*.md",
  ]);
  const changedFiles = diff.split("\n").filter(Boolean);
  console.log(`Changed markdown files (${changedFiles.length}):`);
  changedFiles.forEach((f) => console.log(`  ${f}`));

  if (changedFiles.length === 0) {
    console.log("No markdown changes detected (non-md files may have changed).");
    return {
      merge_result: "no_changes",
      changed_files: "",
      upstream_hash: upstreamHash,
      upstream_behind_count: Number(behind),
    };
  }

  // The actual merge will be done by the merge job — just report what changed
  console.log(`\nResult: merge_result=clean`);

  return {
    merge_result: "clean",
    changed_files: changedFiles.join(","),
    upstream_hash: upstreamHash,
    upstream_behind_count: Number(behind),
  };
}

function emitResult(result) {
  setOutput("merge_result", result.merge_result);
  setOutput("changed_files", result.changed_files);
  setOutput("upstream_hash", result.upstream_hash);
}

if (isDirectRun(import.meta.url)) {
  detectChanges()
    .then(emitResult)
    .catch((err) => {
      console.error("Fatal error:", err);
      process.exit(1);
    });
}
