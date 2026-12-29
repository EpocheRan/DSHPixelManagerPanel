import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const nodeBin = process.execPath;
const sgExe = path.resolve(process.cwd(), 'node_modules/@ast-grep/cli/ast-grep.exe');
const sgCmd = fs.existsSync(sgExe) ? sgExe : path.resolve(process.cwd(), 'node_modules/.bin/ast-grep');

const steps = [
  ['1. OpenSpec 规范校验', nodeBin, ['node_modules/@fission-ai/openspec/bin/openspec.js', 'validate', '--all', '--strict', '--no-interactive']],
  ['2. TypeScript 严格类型检查', nodeBin, ['node_modules/typescript/bin/tsc', '--noEmit']],
  ['3. TypeBox 契约与 Bento 对齐校验', nodeBin, ['scripts/check-contracts.mjs']],
  ['4. ast-grep 语法树红线扫描', sgCmd, ['scan']],
  ['5. Knip 死代码与废导出检查', nodeBin, ['node_modules/knip/bin/knip.js', '--production']],
  ['6. Promptfoo 提示词防膨胀门禁', nodeBin, ['node_modules/promptfoo/dist/src/main.js', 'eval', '--config', 'promptfooconfig.yaml', '--no-cache']]
];

for (const [label, bin, args] of steps) {
  console.log(`\n=== ${label} ===`);
  execFileSync(bin, args, {
    stdio: 'inherit',
    env: { ...process.env, PROMPTFOO_DISABLE_TELEMETRY: '1', PROMPTFOO_DISABLE_UPDATE: '1' }
  });
}

console.log('\n[PASS] All 6 governance gates passed.');
