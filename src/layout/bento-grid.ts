import {
  BentoPodLayoutSchema,
  type BentoPodLayout,
  type OfficeTask,
  type PmLeader
} from '../contracts/office-panel.schema.js';
import { assertValidContract } from '../contracts/validator.js';
import { computeBentoPodLayoutsCore, type BentoGridConfig } from './bento-core.js';

export type { BentoGridConfig };

export interface BentoGridResult {
  layouts: BentoPodLayout[];
  totalRows: number;
}

export function computeBentoPodLayouts(
  leaders: readonly PmLeader[],
  tasks: readonly OfficeTask[],
  cfg: BentoGridConfig
): BentoGridResult {
  const core = computeBentoPodLayoutsCore(leaders, tasks, cfg);
  const layouts = core.layouts.map((raw) =>
    assertValidContract(BentoPodLayoutSchema, raw, `BentoPodLayout(${raw.leaderId})`)
  );
  return { layouts, totalRows: core.totalRows };
}
