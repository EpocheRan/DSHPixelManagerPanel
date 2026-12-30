import {
  PromptBudgetEntrySchema,
  type PromptBudgetEntry
} from '../contracts/office-panel.schema.js';
import { assertValidContract } from '../contracts/validator.js';

export const GLOBAL_PROMPT_MAX_CHARS = 2250;

const RAW_PROMPT_REGISTRY: readonly PromptBudgetEntry[] = [
  {
    id: 'pm-leader',
    file: 'prompts/system/pm-leader.md',
    maxChars: 1400,
    maxLines: 55,
    requiredAnchors: ['工作连续性', '简单问答', '工位', '上下文', 'promote_quick_qa', 'followup_desk', 'dispatch_desk', 'plugin_manager'],
    forbiddenPatterns: ['前端Agent', '后端Agent', '职能群聊', '+1 扩展席', '不占工位']
  },
  {
    id: 'pm-bridge-guard',
    file: 'prompts/system/pm-bridge-guard.md',
    maxChars: 360,
    maxLines: 10,
    requiredAnchors: ['Project Manager', 'pixel_pm_studio', 'followup_desk', 'dispatch_desk'],
    forbiddenPatterns: ['前端Agent', '后端Agent', '职能群聊', '+1 扩展席', '不占工位']
  },
  {
    id: 'quick-qa-router',
    file: 'prompts/system/quick-qa-router.md',
    maxChars: 850,
    maxLines: 35,
    requiredAnchors: ['quick_qa', 'coding_desk', 'JSON'],
    forbiddenPatterns: ['前端Agent', '后端Agent', '职能群聊', '+1 扩展席', '不占工位']
  },
  {
    id: 'task-title',
    file: 'prompts/system/task-title.md',
    maxChars: 400,
    maxLines: 20,
    requiredAnchors: ['当前任务名称', '纯文本'],
    forbiddenPatterns: ['前端Agent', '后端Agent', '职能群聊', '+1 扩展席', '不占工位']
  },
  {
    id: 'worker-batch-output',
    file: 'prompts/system/worker-batch-output.md',
    maxChars: 420,
    maxLines: 14,
    requiredAnchors: ['分批', '摘要', '文件路径'],
    forbiddenPatterns: ['前端Agent', '后端Agent', '职能群聊', '+1 扩展席', '不占工位']
  }
];

export const PROMPT_REGISTRY: readonly PromptBudgetEntry[] = RAW_PROMPT_REGISTRY.map((entry) =>
  assertValidContract(PromptBudgetEntrySchema, entry, `PromptBudgetEntry(${entry.id})`)
);
