import { execFileSync } from "child_process";
import { readFileSync, existsSync } from "fs";
import { resolve } from "path";
import { AUTO_PR_DIR, ROOT, isDirectRun, setOutput } from "./helpers.js";

const TODO_PATH = resolve(AUTO_PR_DIR, "todo-translation.json");

export function collectMergeInfo({
  mergeStatus = process.env.MERGE_STATUS,
  detectChangedFiles = process.env.DETECT_CHANGED_FILES || "",
  baseRef = "HEAD",
  alreadySynced = [],
} = {}) {
  const result = {};
  // 已在 main 同步的文件（含 main 上对应的提交），用于 PR 正文标注
  result.synced_files = alreadySynced;

  // ── merge_result & conflict_files ──
  if (mergeStatus === "conflict") {
    result.merge_result = "conflict";

    if (existsSync(TODO_PATH)) {
      const items = JSON.parse(readFileSync(TODO_PATH, "utf-8"));
      const files = [...new Set(items.map((i) => i.file))];
      result.conflict_files = files.join(",");
    } else {
      result.conflict_files = "";
    }
  } else {
    result.merge_result = "clean";
    result.conflict_files = "";
  }

  // ── changed_files ──
  let changedFiles;
  try {
    // 与本次 sync 的基线（main）比较，而不是与 HEAD 比较：
    // 干净合并时 HEAD 是已经包含 upstream 的 merge commit，与 HEAD 对比会漏掉变更。
    changedFiles = execFileSync(
      "git",
      ["diff", "--name-only", baseRef || "HEAD", "--", ":(glob)src/**/*.md"],
      {
        cwd: ROOT,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    )
      .trim()
      .split("\n")
      .filter(Boolean)
      .join(",");
  } catch {
    changedFiles = "";
    // 只有 git 命令失败时才退回检测阶段的上游变更清单；
    // 成功但结果为空说明最终没有 markdown 变更（例如全部已由 main 同步/翻译后无差异），
    // 不能把 detectChangedFiles 当成 PR 的实际变更文件。
    changedFiles = detectChangedFiles;
  }

  result.changed_files = changedFiles;
  return result;
}

if (isDirectRun(import.meta.url)) {
  const result = collectMergeInfo();
  setOutput("merge_result", result.merge_result);
  setOutput("conflict_files", result.conflict_files);
  setOutput("changed_files", result.changed_files);
  setOutput("synced_files", JSON.stringify(result.synced_files));
}
