import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GLOBAL_PROMPT_MAX_CHARS, PROMPT_REGISTRY } from './registry.js';

export type ManagedPromptId =
  | 'pm-leader'
  | 'pm-bridge-guard'
  | 'quick-qa-router'
  | 'task-title'
  | 'worker-batch-output';

function resolvePackageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let cur = here;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, 'prompts', 'system'))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return process.cwd();
}

const promptCache = new Map<string, string>();

export function loadManagedPrompt(id: ManagedPromptId): string {
  const cached = promptCache.get(id);
  if (cached !== undefined) return cached;

  const entry = PROMPT_REGISTRY.find((item) => item.id === id);
  if (!entry) {
    throw new Error(`[PromptGovernance] Unregistered prompt id: ${id}`);
  }

  const root = resolvePackageRoot();
  const fullPath = path.resolve(root, entry.file);
  const content = fs.readFileSync(fullPath, 'utf8').trim();
  const lines = content.split(/\r?\n/).length;

  if (content.length > entry.maxChars) {
    throw new Error(
      `[PromptGovernance] ${entry.file} exceeds maxChars (${content.length}/${entry.maxChars})`
    );
  }
  if (lines > entry.maxLines) {
    throw new Error(
      `[PromptGovernance] ${entry.file} exceeds maxLines (${lines}/${entry.maxLines})`
    );
  }
  for (const anchor of entry.requiredAnchors) {
    if (!content.includes(anchor)) {
      throw new Error(`[PromptGovernance] ${entry.file} missing required anchor: ${anchor}`);
    }
  }
  for (const forbidden of entry.forbiddenPatterns) {
    if (content.includes(forbidden)) {
      throw new Error(`[PromptGovernance] ${entry.file} contains forbidden pattern: ${forbidden}`);
    }
  }

  promptCache.set(id, content);
  return content;
}

export function verifyAllManagedPrompts(): number {
  let totalChars = 0;
  for (const entry of PROMPT_REGISTRY) {
    const text = loadManagedPrompt(entry.id as ManagedPromptId);
    totalChars += text.length;
  }
  if (totalChars > GLOBAL_PROMPT_MAX_CHARS) {
    throw new Error(
      `[PromptGovernance] Total prompt budget exceeded (${totalChars}/${GLOBAL_PROMPT_MAX_CHARS})`
    );
  }
  return totalChars;
}
