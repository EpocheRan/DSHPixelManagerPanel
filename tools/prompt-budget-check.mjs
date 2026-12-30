import fs from 'node:fs';
import path from 'node:path';

const GLOBAL_MAX_CHARS = 2250;
const BUDGETS = [
  {
    id: 'pm-leader',
    file: 'prompts/system/pm-leader.md',
    maxChars: 1400,
    maxLines: 55,
    anchors: ['工作连续性', '简单问答', '工位', '上下文', 'promote_quick_qa', 'followup_desk', 'dispatch_desk', 'plugin_manager']
  },
  {
    id: 'pm-bridge-guard',
    file: 'prompts/system/pm-bridge-guard.md',
    maxChars: 360,
    maxLines: 10,
    anchors: ['Project Manager', 'pixel_pm_studio', 'followup_desk', 'dispatch_desk']
  },
  {
    id: 'quick-qa-router',
    file: 'prompts/system/quick-qa-router.md',
    maxChars: 850,
    maxLines: 35,
    anchors: ['quick_qa', 'coding_desk', 'JSON']
  },
  {
    id: 'task-title',
    file: 'prompts/system/task-title.md',
    maxChars: 400,
    maxLines: 20,
    anchors: ['当前任务名称', '纯文本']
  },
  {
    id: 'worker-batch-output',
    file: 'prompts/system/worker-batch-output.md',
    maxChars: 420,
    maxLines: 14,
    anchors: ['分批', '摘要', '文件路径']
  }
];
const FORBIDDEN = ['前端Agent', '后端Agent', '职能群聊', '+1 扩展席', '不占工位'];

let totalChars = 0;
let failed = false;

for (const item of BUDGETS) {
  const fullPath = path.resolve(process.cwd(), item.file);
  if (!fs.existsSync(fullPath)) {
    console.error(`[FAIL] Missing prompt file: ${item.file}`);
    failed = true;
    continue;
  }
  const content = fs.readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n').trim();
  const chars = content.length;
  const lines = content.split('\n').length;
  totalChars += chars;

  if (chars > item.maxChars) {
    console.error(`[FAIL] ${item.id} exceeded char budget: ${chars}/${item.maxChars}`);
    failed = true;
  }
  if (lines > item.maxLines) {
    console.error(`[FAIL] ${item.id} exceeded line budget: ${lines}/${item.maxLines}`);
    failed = true;
  }
  for (const anchor of item.anchors) {
    if (!content.includes(anchor)) {
      console.error(`[FAIL] ${item.id} missing required anchor: ${anchor}`);
      failed = true;
    }
  }
  for (const word of FORBIDDEN) {
    if (content.includes(word)) {
      console.error(`[FAIL] ${item.id} contains forbidden tombstone term: ${word}`);
      failed = true;
    }
  }
  if (/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(content)) {
    console.error(`[FAIL] ${item.id} contains forbidden emoji character`);
    failed = true;
  }
  console.log(`[OK] ${item.id}: ${chars}/${item.maxChars} chars, ${lines}/${item.maxLines} lines`);
}

if (totalChars > GLOBAL_MAX_CHARS) {
  console.error(`[FAIL] Global prompt budget exceeded: ${totalChars}/${GLOBAL_MAX_CHARS} chars`);
  failed = true;
} else {
  console.log(`[OK] Global prompt budget: ${totalChars}/${GLOBAL_MAX_CHARS} chars`);
}

if (failed) process.exit(1);
