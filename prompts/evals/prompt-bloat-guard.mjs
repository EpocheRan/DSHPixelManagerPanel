import fs from 'node:fs';
import path from 'node:path';

/**
 * Deterministic local Promptfoo custom provider for anti-bloat governance.
 * Runs offline with zero API keys inside Lefthook pre-commit.
 */
export default class PromptBloatGuardProvider {
  id() {
    return 'local:prompt-bloat-guard';
  }

  async callApi(prompt, context) {
    const vars = context?.vars ?? {};
    const relFile = vars.promptFile;
    const raw = relFile ? fs.readFileSync(path.resolve(process.cwd(), relFile), 'utf8') : String(prompt ?? '');
    const normalized = raw.replace(/\r\n/g, '\n').trim();
    const lines = normalized.split('\n');
    const nonEmptyLines = lines.map((l) => l.trim()).filter(Boolean);
    const uniqueNonEmpty = new Set(nonEmptyLines);
    const duplicateLineCount = nonEmptyLines.length - uniqueNonEmpty.size;
    const emojiMatches = normalized.match(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu) ?? [];

    const report = {
      promptId: vars.promptId ?? 'inline',
      file: relFile ?? 'inline',
      chars: normalized.length,
      lines: lines.length,
      estimatedTokens: Math.ceil(normalized.length * 0.6),
      duplicateLineCount,
      emojiCount: emojiMatches.length,
      content: normalized
    };

    return {
      output: JSON.stringify(report)
    };
  }
}
