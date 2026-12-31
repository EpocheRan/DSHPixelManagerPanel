import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { OutputTruncationState, PmDeliverableItem, PmPreferences } from '../contracts/office-panel.schema.js';
import { buildGitSubprocessEnv } from './git-env.js';

export interface WorkerSettledFeedbackInput {
  readonly kind: 'desk' | 'qa';
  readonly sessionId: string;
  readonly title: string;
  readonly outputText: string;
  readonly mergePolicy: PmPreferences['mergePolicy'];
  readonly errorMsg?: string;
  readonly truncation?: OutputTruncationState;
  readonly contextRatio?: number;
  readonly worktreeBranch?: string;
  readonly worktreeChangedFiles?: number;
  readonly worktreeAlreadyMerged?: boolean;
  readonly deliverables?: readonly PmDeliverableItem[];
  readonly childActivitySummary?: string;
}

export interface WorkerSettledFeedbackOutput {
  readonly summary: string;
  readonly messageText: string;
}

/**
 * Pure builder for PM auto-feedback messages when a dispatched worker or Quick Q&A settles.
 * Guarantees that under `mergePolicy === 'auto_green'` with pending worktree changes, PM is NEVER
 * told to "提醒分支合并确认" (which previously raced ahead of auto-merge and nudged PM to act).
 */
export function buildWorkerSettledFeedbackPayload(
  report: WorkerSettledFeedbackInput
): WorkerSettledFeedbackOutput {
  const shortId = report.sessionId.replace(/^session-/, '').slice(0, 8);
  const cleanTitle =
    report.title.replace(/\s+/g, ' ').trim().slice(0, 40) || (report.kind === 'qa' ? '只读调研' : '工位任务');
  const maxReportChars = report.kind === 'qa' ? 950 : 1800;
  const clipped =
    report.outputText.length > maxReportChars
      ? `${report.outputText.slice(0, maxReportChars)}\n...(已截断)`
      : report.outputText;
  const hasWorktreeChanges = Boolean(report.worktreeBranch && (report.worktreeChangedFiles ?? 0) > 0);
  const isAutoGreen = report.mergePolicy === 'auto_green';

  const wtNote = !hasWorktreeChanges
    ? ''
    : report.worktreeAlreadyMerged
      ? `，分支 \`${report.worktreeBranch}\` 已自动合入主分支`
      : isAutoGreen
        ? `，分支 \`${report.worktreeBranch}\` 有 ${report.worktreeChangedFiles} 个文件变更，已进入自动合并流程`
        : `，分支 \`${report.worktreeBranch}\` 有 ${report.worktreeChangedFiles} 个文件变更待验收`;

  const deliverableNames = (report.deliverables ?? []).map((d) => d.fileName);
  const deliverableNote =
    deliverableNames.length > 0
      ? `\n\n已自动在 PM 对话区投递 ${deliverableNames.length} 项可直接左键打开的产物卡片：${deliverableNames.slice(0, 6).join('、')}${deliverableNames.length > 6 ? ' 等' : ''}。`
      : '';
  const childNote = report.childActivitySummary ? `（${report.childActivitySummary}）` : '';

  if (report.truncation?.truncated) {
    const kindLabel = report.kind === 'qa' ? '只读调研' : '工位任务';
    const t = report.truncation;
    const tokenNote =
      t.outputTokens !== undefined && t.maxOutputTokens !== undefined
        ? `，本轮输出 ${t.outputTokens}/${t.maxOutputTokens} tok`
        : t.outputTokens !== undefined
          ? `，本轮输出 ${t.outputTokens} tok`
          : '';
    const ctxNote =
      report.contextRatio !== undefined && report.contextRatio >= 0.75
        ? `，当前上下文水位已达 ${Math.round(report.contextRatio * 100)}%（建议拆分新工位/交接）`
        : '';
    const contNote =
      t.maxContinuations > 0
        ? `已自动续写 ${t.continuationCount}/${t.maxContinuations} 次仍触及输出上限`
        : '自动续写已关闭';
    const partialPreview = clipped ? `\n\n已保留的部分输出摘要：\n${clipped}` : '';
    return {
      summary: `${kindLabel}「${cleanTitle}」输出被截断、剩余未完成`,
      messageText: `[系统自动回传·输出被截断未完成] ${kindLabel}「${report.title}」（会话 \`${shortId}\`${wtNote}）因达到输出 token 上限被截断，剩余内容未完成（${contNote}${tokenNote}${ctxNote}；判定来源：${t.source}）${childNote}。${partialPreview}\n\n严禁向用户报完成！请先简明告知用户「输出被截断、已有部分已保留但尚未完成」，并据此采取行动：拆分后续子任务、通过 \`followup_desk\` 指示改用分批落盘继续，或请用户确认下一步。`
    };
  }

  if (report.errorMsg) {
    const kindLabel = report.kind === 'qa' ? '只读调研' : '工位任务';
    return {
      summary: `${kindLabel}「${cleanTitle}」执行异常`,
      messageText: `[系统自动回传·执行异常] ${kindLabel}「${report.title}」（会话 \`${shortId}\`）中断：${report.errorMsg}${childNote}\n\n请直接用 1~2 句告知用户异常原因与建议下一步（勿重复派发）。`
    };
  }

  if (report.kind === 'qa') {
    return {
      summary: `只读调研「${cleanTitle}」已完成`,
      messageText: `[系统自动回传·只读调研已完成] 调研「${report.title}」（会话 \`${shortId}\`）${childNote}已输出结论：\n\n${clipped}${deliverableNote}\n\n请直接基于以上结论简洁清晰地回复用户（勿重复派发调研；若确认需改代码，优先用 promote_quick_qa 在原会话转正继续，勿新开 desk；若有长期项目事实可顺手更新 project.md / memory.md）。`
    };
  }

  const closingDirective = !hasWorktreeChanges
    ? '请直接用简洁中文向用户汇报交付结果（勿重复派发，严禁 PM 亲自改代码或执行 git/build/plugin_manager）。'
    : report.worktreeAlreadyMerged
      ? '分支已自动合入主分支，请直接用简洁中文向用户汇报交付结果（勿提醒分支合并确认，亦严禁 PM 亲自执行 git/build/plugin_manager 或重复派发）。'
      : isAutoGreen
        ? '当前工作区已开启「自动合并」，系统正在后台自动校验并合入主分支；请直接用简洁中文向用户汇报交付结果，勿提醒分支合并确认，亦严禁 PM 亲自执行 git/build/plugin_manager 或重复派发。'
        : '请直接用简洁中文向用户汇报交付结果并提醒分支合并确认（勿重复派发，严禁 PM 亲自执行 git merge 或改代码）。';

  return {
    summary: `工位「${cleanTitle}」已完成`,
    messageText: `[系统自动回传·工位任务已完成] 工位「${report.title}」（会话 \`${shortId}\`${wtNote}）${childNote}已完成本轮执行：\n\n${clipped}${deliverableNote}\n\n${closingDirective}`
  };
}

export interface PostMergeDistRefreshResult {
  readonly status: 'rebuilt' | 'failed' | 'skipped';
  readonly reason?: string;
  readonly isDshPlugin: boolean;
  readonly command?: string;
  readonly durationMs?: number;
  readonly error?: string;
}

function findNodeExecutableFromEnv(env: NodeJS.ProcessEnv): string {
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const rawPath = env[pathKey] ?? '';
  const exeName = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of rawPath.split(path.delimiter)) {
    const clean = dir.trim();
    if (!clean) continue;
    const candidate = path.join(clean, exeName);
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // skip inaccessible PATH segment
    }
  }
  return exeName;
}

/**
 * After `auto_green` merges a branch into the main workspace, refresh `dist/` automatically
 * ONLY when the repository has a `package.json` with `scripts.build` AND already has an existing
 * `dist/` directory on disk (indicating an actively built bundle / DSH plugin where stale `dist/`
 * would otherwise lag behind merged `src/`).
 */
export async function runPostMergeDistRefresh(
  repoRoot: string,
  options?: { readonly timeoutMs?: number }
): Promise<PostMergeDistRefreshResult> {
  const pkgPath = path.join(repoRoot, 'package.json');
  const distDir = path.join(repoRoot, 'dist');
  if (!fs.existsSync(pkgPath)) {
    return { status: 'skipped', reason: 'no_package_json', isDshPlugin: false };
  }
  let pkg: {
    readonly scripts?: Readonly<Record<string, unknown>>;
    readonly dsh?: unknown;
  };
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      readonly scripts?: Readonly<Record<string, unknown>>;
      readonly dsh?: unknown;
    };
  } catch {
    return { status: 'skipped', reason: 'invalid_package_json', isDshPlugin: false };
  }
  const isDshPlugin = Boolean(pkg.dsh && typeof pkg.dsh === 'object');
  const buildScript = typeof pkg.scripts?.['build'] === 'string' ? pkg.scripts['build'].trim() : '';
  if (!buildScript) {
    return { status: 'skipped', reason: 'no_build_script', isDshPlugin };
  }
  if (!fs.existsSync(distDir)) {
    return { status: 'skipped', reason: 'no_existing_dist', isDshPlugin };
  }

  const env = buildGitSubprocessEnv();
  const timeoutMs = options?.timeoutMs ?? 120_000;
  const startedAt = Date.now();

  // Fast direct execution for simple `node <script>` build commands (avoids shell/pnpm PATH issues).
  const simpleNodeMatch = /^node\s+([^\s&|;<>]+)(?:\s+(.*))?$/.exec(buildScript);
  if (simpleNodeMatch && simpleNodeMatch[1] && !/[&|;<>`$]/.test(buildScript)) {
    const scriptArg = simpleNodeMatch[1];
    const extraArgs = simpleNodeMatch[2] ? simpleNodeMatch[2].trim().split(/\s+/).filter(Boolean) : [];
    const nodeBin = findNodeExecutableFromEnv(env);
    const res = await new Promise<{ readonly ok: boolean; readonly stderr: string }>((resolve) => {
      execFile(
        nodeBin,
        [scriptArg, ...extraArgs],
        { cwd: repoRoot, env, timeout: timeoutMs, windowsHide: true, encoding: 'utf8' },
        (err, stdout, stderr) => {
          if (!err) {
            resolve({ ok: true, stderr: '' });
            return;
          }
          const detail = [stderr, stdout, err.message].map((s) => String(s ?? '').trim()).filter(Boolean).join('\n');
          resolve({ ok: false, stderr: detail.slice(0, 320) });
        }
      );
    });
    const durationMs = Date.now() - startedAt;
    if (res.ok) {
      return { status: 'rebuilt', isDshPlugin, command: buildScript, durationMs };
    }
    return { status: 'failed', isDshPlugin, command: buildScript, durationMs, error: res.stderr || '构建失败' };
  }

  // Fallback for composite npm/pnpm build scripts.
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = await new Promise<{ readonly ok: boolean; readonly stderr: string }>((resolve) => {
    execFile(
      npmBin,
      ['run', 'build'],
      {
        cwd: repoRoot,
        env,
        timeout: timeoutMs,
        windowsHide: true,
        shell: process.platform === 'win32',
        encoding: 'utf8'
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, stderr: '' });
          return;
        }
        const detail = [stderr, stdout, err.message].map((s) => String(s ?? '').trim()).filter(Boolean).join('\n');
        resolve({ ok: false, stderr: detail.slice(0, 320) });
      }
    );
  });
  const durationMs = Date.now() - startedAt;
  if (res.ok) {
    return { status: 'rebuilt', isDshPlugin, command: 'npm run build', durationMs };
  }
  return { status: 'failed', isDshPlugin, command: 'npm run build', durationMs, error: res.stderr || '构建失败' };
}

export function buildAutoMergeOutcomeFeedback(params: {
  readonly outcome: 'merged' | 'manual_fallback';
  readonly branch: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly reason?: string;
  readonly distRefresh?: PostMergeDistRefreshResult;
}): WorkerSettledFeedbackOutput {
  const cleanTitle = params.title.replace(/\s+/g, ' ').trim().slice(0, 40) || params.branch;
  if (params.outcome === 'manual_fallback') {
    const detail = (params.reason ?? '自动合并未能完成，已转为人工确认').slice(0, 260);
    return {
      summary: `分支 ${params.branch} 自动合并转人工确认`,
      messageText: `[系统自动回传·自动合并转人工确认] 分支 \`${params.branch}\`（任务「${cleanTitle}」）自动合入 \`${params.baseBranch}\` 未能自动完成，已转为人工确认：${detail}\n\n请简洁向用户说明阻断原因并提醒分支合并确认；如需修改代码或解决冲突，请通过 \`followup_desk\` 交原工位处理，严禁 PM 亲自改代码或执行 git merge。`
    };
  }

  const refresh = params.distRefresh;
  if (refresh?.status === 'failed') {
    return {
      summary: `分支 ${params.branch} 已自动合并但 dist 构建失败`,
      messageText: `[系统自动回传·自动合并后构建失败] 分支 \`${params.branch}\`（任务「${cleanTitle}」）已自动合入 \`${params.baseBranch}\` 并清理 Worktree，但主目录 \`dist\` 自动重建失败：${refresh.error ?? '未知错误'}\n\n请简洁告知用户，并通过 \`followup_desk\` 或 \`dispatch_desk\` 派工位修复构建（严禁 PM 亲自改代码或运行 build）。`
    };
  }

  const distNote =
    refresh?.status === 'rebuilt'
      ? `，且主目录 \`dist\` 已自动重建同步（${refresh.durationMs ?? 0}ms）${refresh.isDshPlugin ? '；本仓库为 DSH 插件，如需立即生效可由用户在插件管理重载或通过 followup_desk 交原工位完成重载核验' : ''}`
      : '';
  return {
    summary: `分支 ${params.branch} 已自动合入 ${params.baseBranch}${refresh?.status === 'rebuilt' ? '并同步重建 dist' : ''}`,
    messageText: `[系统自动回传·自动合并已完成] 分支 \`${params.branch}\`（任务「${cleanTitle}」）已自动合入 \`${params.baseBranch}\` 并清理对应 Worktree${distNote}。\n\n请简洁向用户同步最终已合入结果，无需提醒分支合并确认，严禁 PM 亲自执行 git/build/plugin_manager 或重复派发。`
  };
}
