import { execFileSync, execSync } from "child_process";
import { existsSync, readFileSync, unlinkSync } from "fs";
import { resolve } from "path";
import { detectChanges, findAlreadySyncedFiles } from "../src/detect-changes.js";
import { resolveConflicts, hasConflictMarkers } from "../src/resolve-conflicts.js";
import { translateConflicts } from "../src/translator.js";
import { applyTranslations } from "../src/apply-translations.js";
import { collectMergeInfo } from "../src/collect-merge-info.js";
import { createPrAndRequestReview } from "../src/create-pr-and-review.js";
import {
  AUTO_PR_DIR,
  ROOT,
  STATE_PATH,
  isFileIgnored,
  isLocal,
  readJson,
  readState,
  writeState,
} from "../src/helpers.js";

const TODO_PATH = resolve(AUTO_PR_DIR, "todo-translation.json");
const DONE_PATH = resolve(AUTO_PR_DIR, "done-translation.json");
const IGNORE_GLOBS = "src/style-guide/*"; // 忽略翻译的文件 glob 列表，逗号分隔，src/style-guide/*

function isTruthy(value) {
  return value === true || value === "true" || value === "1";
}

function command(commandLine, { inherit = false } = {}) {
  return execSync(commandLine, {
    cwd: ROOT,
    encoding: "utf-8",
    stdio: inherit ? "inherit" : ["pipe", "pipe", "pipe"],
  });
}

function commandOutput(commandLine) {
  return command(commandLine).trim();
}

function git(args) {
  return execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf-8",
    stdio: "inherit",
  });
}

function removeGeneratedArtifacts() {
  for (const path of [TODO_PATH, DONE_PATH, STATE_PATH]) {
    if (existsSync(path)) unlinkSync(path);
  }
}

function ensureCleanWorkingTree() {
  const status = commandOutput("git status --porcelain");
  if (!status) return;

  console.error("Working tree has uncommitted changes. Local merge test would be unsafe:\n");
  console.error(status);
  process.exit(1);
}

// 提交前兜底检查：任何 staging 中的文件都不允许残留 git 冲突标记。
// resolve-conflicts 已经能正确处理空 ours/theirs 的冲突块，这里防止未来
// 再出现解析失败时把 <<<<<<< / ======= / >>>>>>> 提交进 PR。
function assertNoConflictMarkers() {
  const output = commandOutput("git diff --cached --name-only --diff-filter=ACMR");
  const files = output ? output.split("\n").filter(Boolean) : [];
  const offenders = [];

  for (const file of files) {
    const fullPath = resolve(ROOT, file);
    if (!existsSync(fullPath)) continue;
    if (hasConflictMarkers(readFileSync(fullPath, "utf-8"))) {
      offenders.push(file);
    }
  }

  if (offenders.length > 0) {
    throw new Error(
      `Refusing to commit files with unresolved git conflict markers:\n${offenders
        .map((file) => `  - ${file}`)
        .join("\n")}`,
    );
  }
}

function configureGitUser() {
  if (isLocal()) return; // 本地不改用户配置
  command('git config user.name "github-actions[bot]"');
  command('git config user.email "github-actions[bot]@users.noreply.github.com"');
}

function getSyncBaseHash(upstreamBranch) {
  const base = commandOutput(`git merge-base HEAD origin/${upstreamBranch}`);
  return commandOutput(`git rev-parse --short ${base}`);
}

function checkExistingSyncPr() {
  try {
    const output = execSync(
      'gh pr list --label "从英文版同步" --state open --json number --jq "length"',
      { cwd: ROOT, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
    ).trim();
    const count = parseInt(output, 10) || 0;
    console.log(`Existing sync PRs in review: ${count}`);
    return count;
  } catch (err) {
    console.warn("Failed to check existing sync PRs (gh CLI may not be available):", err.message);
    return 0;
  }
}

function isBlockedByExistingSyncPr(state) {
  return (state.existing_sync_pr_count || 0) > 0;
}

async function prepareStage() {
  const upstreamRepo = process.env.UPSTREAM_REPO || "vuejs/docs";
  const upstreamBranch = process.env.UPSTREAM_BRANCH || "upstream";
  const syncBranch = process.env.SYNC_BRANCH || "sync";
  const targetBranch = process.env.TARGET_BRANCH || "main";
  const upstreamRef = `origin/${upstreamBranch}`;
  const mainRef = `origin/${targetBranch}`;

  console.log("Stage 1/3: prepare before AI translation");
  removeGeneratedArtifacts();
  configureGitUser();
  if (!isLocal()) {
    command(`git fetch origin ${upstreamBranch}`, { inherit: true });
    command(`git fetch origin ${syncBranch}`, { inherit: true });
    command(`git fetch origin ${targetBranch}`, { inherit: true });
    // 创建本地 upstream 分支指向 origin/upstream，供后续 git diff/merge-base 使用
    command(`git branch -f ${upstreamBranch} origin/${upstreamBranch}`, { inherit: true });
  }

  // 计算 main 已经同步过的 upstream 改动。必须在把 sync 重置到 main 之前比较：
  // 先基于最新 main 算出哪些文件无需再带入，再把 sync 基线切到 main。
  let alreadySyncedEntries = [];
  try {
    alreadySyncedEntries = findAlreadySyncedFiles({
      mainRef,
      upstreamRef,
      previousSyncRef: `origin/${syncBranch}`,
    });
    const alreadySyncedFiles = alreadySyncedEntries.map((entry) => entry.file);
    if (alreadySyncedFiles.length > 0) {
      console.log(
        `Files already synced in ${targetBranch} (will be excluded from sync changes): ${alreadySyncedFiles.join(", ")}`,
      );
    }
  } catch (err) {
    console.warn("Failed to detect files already synced in main:", err.message);
  }

  if (!isLocal()) {
    // 关键：始终以最新 main 为基线重建 sync。
    // 旧 sync 里可能残留上一次自动翻译的旧措辞 / 旧 lockfile，直接合并会把它们
    // 反向带回 PR（覆盖社区 PR 已合并到 main 的更新）。需要同步的 upstream 变更
    // 会在下面重新合并、翻译。
    command(`git checkout -B ${syncBranch} ${mainRef}`, { inherit: true });
  }

  const syncBaseHash = getSyncBaseHash(upstreamBranch);
  const detected = await detectChanges({ upstreamBranch, syncBranch });
  const baseState = {
    upstream_repo: upstreamRepo,
    upstream_branch: upstreamBranch,
    sync_branch: syncBranch,
    target_branch: targetBranch,
    sync_base_hash: syncBaseHash,
    upstream_hash: detected.upstream_hash,
    detect_changed_files: detected.changed_files,
    upstream_behind_count: detected.upstream_behind_count,
    // 特定文件跳过翻译，命中这个 glob 匹配的文件，不会在 todo-translation.json 中生成
    ignore_globs: IGNORE_GLOBS,
    // main 已经同步过的文件（保留 main 版本，不进入翻译队列/PR 变更）
    already_synced_files: alreadySyncedEntries.map((entry) => entry.file).join(","),
    already_synced_details: alreadySyncedEntries,
    // 本次 sync 分支的基线（main）提交，用于统计 PR 的真实变更文件
    target_base_hash: commandOutput(`git rev-parse ${mainRef}`),
  };

  // 打印被 IGNORE_GLOBS 忽略的文件清单
  if (IGNORE_GLOBS && detected.changed_files) {
    const changedFiles = detected.changed_files.split(",").filter(Boolean);
    const ignoredFiles = changedFiles.filter((file) => isFileIgnored(file, IGNORE_GLOBS));
    if (ignoredFiles.length > 0) {
      console.log(`\n以下文件匹配 ignore_globs ("${IGNORE_GLOBS}")，跳过 AI 翻译:`);
      ignoredFiles.forEach((f) => console.log(`  ⏭️  ${f}`));
      console.log(`共 ${ignoredFiles.length} 个文件将被排除在翻译队列之外\n`);
    }
  }

  if (detected.merge_result === "no_changes") {
    writeState({
      ...baseState,
      merge_result: "no_changes",
      merge_status: "skipped",
      has_changes: false,
    });
    console.log("No markdown changes to sync. Later stages will skip.");
    return;
  }

  let existingSyncPrCount = 0;
  if (!isLocal()) {
    existingSyncPrCount = checkExistingSyncPr();
    if (existingSyncPrCount > 0) {
      console.log(
        `Found ${existingSyncPrCount} open PR(s) with label '从英文版同步'. ` +
          "Will generate todo-translation.json but skip AI translation.",
      );
    }
  }

  if (isLocal()) {
    ensureCleanWorkingTree();
  }

  let mergeStatus;
  try {
    command(`git merge origin/${upstreamBranch} --no-edit`, { inherit: true });
    mergeStatus = "clean";
  } catch (err) {
    if (err.status !== 1) {
      throw err;
    }
    mergeStatus = "conflict";
    console.log("Merge has conflicts. Resolving conflict blocks before translation.");
  }

  // 把 main 已经同步过的文件恢复为 main 的版本：
  // - 有冲突时，上面 merge 留下的是带 theirs 的冲突标记/上游英文，不能直接采用；
  // - 无冲突时（merge 已自动 commit），也可能把 main 上更新的措辞/lockfile 改回旧版本。
  const restoredEntries = [];
  if (alreadySyncedEntries.length > 0) {
    console.log("\nmain 已经同步过的文件，保留 main 版本，不纳入本次 sync 变更：");
    for (const entry of alreadySyncedEntries) {
      const file = entry.file;
      try {
        git(["checkout", mainRef, "--", file]);
        git(["add", "--", file]);
        restoredEntries.push(entry);
        console.log(`  ⏭️  ${file}`);
      } catch (err) {
        console.warn(`  ⚠️  无法恢复 ${file}，将按普通流程处理: ${err.message}`);
      }
    }
  }

  // 无论是否有冲突，都要检测新文件/修改文件加入翻译队列
  // 先写入 state（含 ignore_globs），供 resolveConflicts 读取过滤
  writeState({
    ...baseState,
    already_synced_files: restoredEntries.map((entry) => entry.file).join(","),
    already_synced_details: restoredEntries,
    target_base_hash: commandOutput(`git rev-parse ${mainRef}`),
    existing_sync_pr_count: existingSyncPrCount,
    merge_result: mergeStatus,
    merge_status: mergeStatus,
    has_changes: true,
  });

  const replacements = resolveConflicts();
  if (replacements.length > 0) {
    console.log(`Prepared ${replacements.length} item(s) for translation.`);
  }
  console.log("[todo-translation.json]", JSON.stringify(readJson(TODO_PATH, []), null, 2));
}

async function translateStage() {
  const state = readState();
  const skipTranslateGate = isTruthy(process.env.SKIP_TRANSLATE_GATE);
  const provider = process.env.TRANSLATE_PROVIDER || (isLocal() ? "claude" : "copilot");

  console.log("Stage 2/3: translate with AI and apply results");

  if (isBlockedByExistingSyncPr(state)) {
    console.log("Blocked by existing sync PR in review. Skipping translation.");
    writeState({ ...state, translation_status: "skipped" });
    return;
  }

  if (!state.has_changes || state.merge_result === "no_changes") {
    console.log("No changes were prepared. Skipping translation.");
    writeState({ ...state, translation_status: "skipped" });
    return;
  }

  // 检查是否存在待翻译内容（来自冲突、新增文件、或修改文件）
  const hasTodoItems = existsSync(TODO_PATH);
  if (!hasTodoItems) {
    console.log("No todo-translation.json found. No translation needed.");
    writeState({ ...state, translation_status: "skipped" });
    return;
  }

  let translation;
  try {
    translation = await translateConflicts({ provider });
  } catch (err) {
    writeState({
      ...state,
      translation_status: "failed",
      translation_provider: provider,
    });

    if (skipTranslateGate) {
      console.warn("Translation failed, but SKIP_TRANSLATE_GATE=true. Continuing.");
      return;
    }

    throw err;
  }

  let applied = false;
  console.log("[done-translation.json]", JSON.stringify(readJson(DONE_PATH, []), null, 2));
  if (existsSync(DONE_PATH)) {
    applyTranslations();
    // 将翻译后的内容重新暂存，确保 staging area 包含中文版
    command("git add -A", { inherit: true });
    applied = true;
  } else {
    console.log("No done-translation.json found. Nothing to apply.");
  }

  writeState({
    ...state,
    translation_status: translation.status,
    translation_provider: provider,
    translations_applied: applied,
  });
}

async function submitStage() {
  const state = readState();
  const skipTranslateGate = isTruthy(process.env.SKIP_TRANSLATE_GATE);

  console.log("Stage 3/3: submit sync branch and create PR");

  if (isBlockedByExistingSyncPr(state)) {
    console.log("Blocked by existing sync PR in review. Skipping submit.");
    return;
  }

  if (!state.has_changes || state.merge_result === "no_changes") {
    console.log("No changes were prepared. Skipping submit.");
    return;
  }

  if (
    state.merge_status === "conflict" &&
    state.translation_status === "failed" &&
    !skipTranslateGate
  ) {
    throw new Error("Translation failed. Refusing to submit without SKIP_TRANSLATE_GATE=true.");
  }

  const info = collectMergeInfo({
    mergeStatus: state.merge_status,
    detectChangedFiles: state.detect_changed_files,
    baseRef: state.target_base_hash,
    alreadySynced: state.already_synced_details || [],
  });
  const nextState = {
    ...state,
    merge_result: info.merge_result,
    conflict_files: info.conflict_files,
    changed_files: info.changed_files,
    synced_files: info.synced_files,
    create_pr: isTruthy(process.env.CREATE_PR),
  };
  writeState(nextState);

  if (isLocal()) {
    console.log("[local dry-run] Skipping commit and push to sync.");
  } else if (!nextState.create_pr) {
    console.log("[skip-create-pr] CREATED_PR=false, skipping commit and push.");
  } else {
    command("git add -A", { inherit: true });
    assertNoConflictMarkers();

    let hasStagedChanges = false;
    try {
      command("git diff --cached --quiet");
    } catch (err) {
      if (err.status !== 1) throw err;
      hasStagedChanges = true;
    }

    if (!hasStagedChanges) {
      console.log("No changes to commit.");
    } else {
      const message = `sync(autopr): merge upstream ${nextState.upstream_hash}
- Merge result: ${nextState.merge_result}
- Upstream: ${nextState.upstream_repo}@${nextState.upstream_hash}
sync #${nextState.upstream_hash}`;

      git(["commit", "-m", message]);
    }

    // 提交后检查相对本次 main 基线的净 diff：如果为空（例如本轮 upstream 改动
    // 全部被判定为 main 已同步，翻译结果也与 main 一致），不要强推一个与 main
    // 内容相同的 sync 分支，也不要创建空 PR。
    let hasChangesToSubmit = false;
    try {
      command(`git diff --quiet ${nextState.target_base_hash} HEAD --`);
    } catch (err) {
      if (err.status !== 1) throw err;
      hasChangesToSubmit = true;
    }

    if (!hasChangesToSubmit) {
      console.log("No changes to submit. Skipping push and PR creation.");
      return;
    }

    git(["push", "origin", nextState.sync_branch, "--force-with-lease"]);
  }

  await createPrAndRequestReview({
    local: isLocal(),
    upstreamRepo: nextState.upstream_repo,
    syncBranch: nextState.sync_branch,
    targetBranch: nextState.target_branch,
    upstreamHash: nextState.upstream_hash,
    syncBaseHash: nextState.sync_base_hash,
    mergeResult: nextState.merge_result,
    conflictFiles: nextState.conflict_files,
    changedFiles: nextState.changed_files,
    skipCreatePr: !nextState.create_pr,
    ignoreGlobs: nextState.ignore_globs,
    detectChangedFiles: nextState.detect_changed_files,
    syncedFiles: nextState.synced_files,
    githubRepository: process.env.GITHUB_REPOSITORY,
    ghToken: process.env.GH_TOKEN || process.env.GITHUB_TOKEN,
  });
}

async function run() {
  const stage = process.argv[2];

  if (stage === "prepare") {
    await prepareStage();
  } else if (stage === "translate") {
    await translateStage();
  } else if (stage === "submit") {
    await submitStage();
  } else if (stage === "--help" || stage === "-h") {
    console.log("Usage: stage.js <prepare|translate|submit>");
  } else {
    console.error("Usage: stage.js <prepare|translate|submit>");
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
