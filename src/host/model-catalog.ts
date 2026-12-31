import type {
  AvailableModelOption,
  PmMeta,
  TaskModelPreference
} from '../contracts/office-panel.schema.js';
import type {
  HostAgentDefaultModelService,
  HostAgentsService,
  HostContext,
  HostLlmService,
  HostSessionControllerService,
  HostSessionProjectionsService,
  HostSessionsService
} from './dsh-types.js';

export interface ResolvedModelSelection {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

export interface ProviderBridgeHint {
  readonly id?: string | null;
  readonly name?: string | null;
  readonly description?: string | null;
}

const BRIDGE_PROVIDER_ID_PATTERNS: readonly RegExp[] = [
  /(?:^|[-_:/])(?:antigravity|agy|agy[-_]?link)(?:$|[-_:/])/i,
  /(?:^|[-_:/])(?:claude[-_]?code|claude[-_](?:cli|acp))(?:$|[-_:/])/i,
  /(?:^|[-_:/])codex[-_](?:cli|acp|agent)(?:$|[-_:/])/i,
  /(?:^|[-_:/])cursor[-_](?:agent|cli|acp)(?:$|[-_:/])/i,
  /(?:^|[-_:/])gemini[-_](?:cli|acp|app)(?:$|[-_:/])/i,
  /(?:^|[-_:/])(?:opencode|aider|cline|roo|kiro|amp|goose)[-_](?:cli|acp|agent)(?:$|[-_:/])/i,
  /(?:^|[-_:/])(?:windsurf|devin)[-_]agent(?:$|[-_:/])/i,
  /(?:^|[-_:/])acp$/i,
  /(?:^|[-_:/])acp[-_:/](?:bridge|agent|cli|link)(?:$|[-_:/])/i,
  /(?:^|[-_:/])(?:agent|cli)[-_]?bridge(?:$|[-_:/])/i,
  /(?:^|[-_:/])cascade(?:$|[-_:/])/i
];

const BRIDGE_PROVIDER_METADATA_PATTERNS: readonly RegExp[] = [
  /\bagy\s*cli\b/i,
  /\b(?:antigravity|claude\s*code|codex\s*cli|cursor\s*agent|gemini\s*cli|gemini\s*app)\b/i,
  /\b(?:acp\s*bridge|agent\s*bridge|cli\s*bridge|external\s*agent|task\s*mode)\b/i,
  /\((?:[^)]*\b(?:acp|agy\s*cli|agent\s*bridge|cli\s*bridge|task\s*mode)\b[^)]*)\)/i
];

/**
 * Single authoritative classifier distinguishing external Agent / CLI bridge providers
 * (e.g. `antigravity`, `agy`, `claude-code`, `codex-cli`, `cursor-agent`, `*-acp`,
 * `*-agent-bridge`, or providers declaring bridge metadata) from direct LLM APIs and
 * pure LLM API forwarding proxies (e.g. `dsh-connect-workbuddy`, `deepseek-official`,
 * `aliyun`, `kimi-coding`, `minimax-cn`, OpenAI/Anthropic relays).
 */
export function isExternalAgentBridgeProvider(
  provider: string | ProviderBridgeHint | null | undefined
): boolean {
  if (!provider) return false;
  const id = typeof provider === 'string' ? provider.trim() : (provider.id ?? '').trim();
  const name = typeof provider === 'string' ? '' : (provider.name ?? '').trim();
  const description = typeof provider === 'string' ? '' : (provider.description ?? '').trim();

  if (id && BRIDGE_PROVIDER_ID_PATTERNS.some((re) => re.test(id))) {
    return true;
  }
  const metaText = [name, description].filter(Boolean).join(' ');
  if (metaText && BRIDGE_PROVIDER_METADATA_PATTERNS.some((re) => re.test(metaText))) {
    return true;
  }
  return false;
}

/**
 * Context-aware wrapper that enriches a bare provider id with live `llm.listProviders()`
 * display metadata before running `isExternalAgentBridgeProvider`.
 */
export function isExternalAgentBridgeProviderInContext(
  ctx: HostContext,
  provider: string | null | undefined
): boolean {
  const cleanId = typeof provider === 'string' ? provider.trim() : '';
  if (!cleanId) return false;
  if (isExternalAgentBridgeProvider(cleanId)) return true;

  const llm = ctx.get<HostLlmService>('llm');
  if (!llm || typeof llm.listProviders !== 'function') return false;
  try {
    const matched = (llm.listProviders() ?? []).find((p) => p?.id === cleanId);
    if (!matched) return false;
    return isExternalAgentBridgeProvider({ id: matched.id, name: matched.name });
  } catch {
    return false;
  }
}

interface TaskModelDispatchResolution {
  readonly selection: ResolvedModelSelection | null;
  readonly source: 'follow_pm' | 'custom' | 'fallback_pm';
  readonly warning?: string;
}

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  off: '关闭',
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高'
};

function formatEffortLabel(id: string, name?: string): string {
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (cleanName) return cleanName;
  const mapped = EFFORT_LABELS[id.toLowerCase()];
  return mapped ?? id;
}

function normalizeSelection(raw: {
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
} | undefined | null): ResolvedModelSelection | null {
  if (!raw?.provider || !raw?.model) return null;
  const provider = raw.provider.trim();
  const model = raw.model.trim();
  if (!provider || !model) return null;
  const effort = typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()
    ? raw.reasoningEffort.trim()
    : undefined;
  return {
    provider,
    model,
    ...(effort ? { reasoningEffort: effort } : {})
  };
}

/**
 * Query DSH's real live LLM provider/model catalog including supported reasoning efforts.
 * Never hardcodes any model list.
 */
export async function listAvailableModels(ctx: HostContext): Promise<AvailableModelOption[]> {
  const llm = ctx.get<HostLlmService>('llm');
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return [];
  }

  let providers: readonly { readonly id: string; readonly name: string }[] = [];
  try {
    providers = llm.listProviders() ?? [];
  } catch {
    return [];
  }

  const listModels = llm.listModels.bind(llm);
  const resolveModelInfo = typeof llm.resolveModelInfo === 'function' ? llm.resolveModelInfo.bind(llm) : null;

  const providerResults = await Promise.all(
    providers
      .filter((p): p is { readonly id: string; readonly name: string } => Boolean(p?.id))
      .map(async (p) => {
        const providerName = (p.name || p.id).trim();
        const models = await listModels(p.id).catch(() => []);
        const validModels = models.filter((m) => Boolean(m?.id));
        const resolved = await Promise.all(
          validModels.map(async (m): Promise<AvailableModelOption> => {
            let reasoningEfforts: { id: string; label: string }[] = [];
            let defaultReasoningEffort: string | undefined;
            let resolvedName = (m.name || m.id).trim();

            if (resolveModelInfo) {
              const info = await resolveModelInfo(p.id, m.id).catch(() => undefined);
              if (info?.name?.trim()) {
                resolvedName = info.name.trim();
              }
              const efforts = info?.reasoning?.efforts ?? [];
              reasoningEfforts = efforts
                .filter((e) => typeof e?.id === 'string' && e.id.trim().length > 0)
                .map((e) => ({
                  id: e.id.trim(),
                  label: formatEffortLabel(e.id.trim(), e.name)
                }));
              if (
                typeof info?.reasoning?.defaultEffort === 'string' &&
                info.reasoning.defaultEffort.trim().length > 0 &&
                reasoningEfforts.some((e) => e.id === info.reasoning?.defaultEffort?.trim())
              ) {
                defaultReasoningEffort = info.reasoning.defaultEffort.trim();
              }
            }

            return {
              provider: p.id,
              providerName,
              model: m.id,
              modelName: resolvedName,
              reasoningEfforts,
              ...(defaultReasoningEffort ? { defaultReasoningEffort } : {})
            };
          })
        );
        return resolved;
      })
  );

  const out: AvailableModelOption[] = [];
  const seen = new Set<string>();
  for (const list of providerResults) {
    for (const item of list) {
      const key = `${item.provider}:::${item.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }

  return out;
}

/**
 * Read the PM session's recorded model selection synchronously from live agent or session projection
 * without falling back to `pmModelLabel` or global `agentDefaultModel`.
 */
function readRecordedPmModelSelection(
  ctx: HostContext,
  meta: PmMeta | null | undefined
): ResolvedModelSelection | null {
  const pmSid = meta?.pmSessionId;
  if (!pmSid) return null;

  const agents = ctx.get<HostAgentsService>('agents');
  const livePmAgent = agents?.get(pmSid);
  const fromLiveModel = normalizeSelection(livePmAgent?.model?.current?.());
  if (fromLiveModel) return fromLiveModel;

  const fromLiveOptions = normalizeSelection(livePmAgent?.options);
  if (fromLiveOptions) return fromLiveOptions;

  const sessions = ctx.get<HostSessionsService>('sessions');
  const pmSession = sessions?.get(pmSid);
  const projections = ctx.get<HostSessionProjectionsService>('sessionProjections');
  if (pmSession && projections && typeof projections.getProjections === 'function') {
    try {
      const res = projections.getProjections(pmSession, ['modelSelection']);
      if (
        'values' in res &&
        res.values &&
        typeof res.values['modelSelection'] === 'object' &&
        res.values['modelSelection']
      ) {
        const ms = res.values['modelSelection'] as {
          readonly next?: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string } | null;
          readonly lastUsed?: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string } | null;
        };
        const fromProj = normalizeSelection(ms.next ?? ms.lastUsed ?? undefined);
        if (fromProj) return fromProj;
      }
    } catch {
      // ignore optional projection errors
    }
  }
  return null;
}

function parsePmModelLabel(meta: PmMeta | null | undefined): ResolvedModelSelection | null {
  if (!meta?.pmModelLabel || !meta.pmModelLabel.includes('/')) return null;
  const [rawProvider, ...rest] = meta.pmModelLabel.split('/');
  return normalizeSelection({
    provider: rawProvider,
    model: rest.join('/')
  });
}

async function resolveExplicitPmModelSelection(
  ctx: HostContext,
  meta: PmMeta | null | undefined
): Promise<ResolvedModelSelection | null> {
  const recorded = readRecordedPmModelSelection(ctx, meta);
  if (recorded) return recorded;

  const parsed = parsePmModelLabel(meta);
  if (parsed) {
    const stillAvailable = await isModelSelectionAvailable(ctx, parsed.provider, parsed.model);
    if (stillAvailable) return parsed;
  }
  return null;
}

/**
 * External agent bridges (e.g. antigravity/agy, claude-code, codex-cli, cursor-agent, *-acp)
 * spawn a full external agent loop that is slow for quick PM turns and often drops system prompts.
 * Prefer a fast direct LLM or pure API proxy when available.
 */
async function resolveDirectFastLlmSelection(ctx: HostContext): Promise<ResolvedModelSelection | null> {
  const llm = ctx.get<HostLlmService>('llm');
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return null;
  }
  try {
    const providers = llm.listProviders().filter((p) => !isExternalAgentBridgeProvider(p));
    providers.sort((a, b) => {
      const rank = (id: string) => (id === 'deepseek-official' ? 0 : id.includes('deepseek') ? 1 : 2);
      return rank(a.id) - rank(b.id);
    });
    for (const p of providers) {
      const models = await llm.listModels(p.id).catch(() => []);
      if (!models || models.length === 0) continue;
      const preferred =
        models.find((m) => /flash|chat/i.test(m.id)) ??
        models.find((m) => !/reasoner|r1/i.test(m.id)) ??
        models[0];
      if (preferred) {
        return { provider: p.id, model: preferred.id };
      }
    }
  } catch {
    // fall back to default selection
  }
  return null;
}

interface PmOrQaAgentOptionsResolution {
  readonly agentOptions?: {
    readonly provider?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
  };
  readonly resolvedModel: ResolvedModelSelection | null;
  readonly modelLabel: string | null;
}

/**
 * Self-heal an already-live or just-resumed Agent that has no recorded or fallback model
 * (e.g., an empty rotated PM session created prior to `agentOptions` wiring) without overwriting
 * any valid existing model selection.
 */
export function ensureLiveAgentModelSelection(
  agent:
    | {
        readonly model?: {
          current?(): { readonly provider?: string; readonly model?: string } | undefined;
          select?(selection: {
            readonly provider: string;
            readonly model: string;
            readonly reasoningEffort?: string;
          }): void;
        };
      }
    | null
    | undefined,
  fallbackSelection: ResolvedModelSelection | null | undefined
): boolean {
  if (!agent?.model || typeof agent.model.select !== 'function') return false;
  const cur = agent.model.current?.();
  if (cur?.provider && cur?.model) return false;
  if (!fallbackSelection?.provider || !fallbackSelection?.model) return false;
  agent.model.select({
    provider: fallbackSelection.provider,
    model: fallbackSelection.model,
    ...(fallbackSelection.reasoningEffort ? { reasoningEffort: fallbackSelection.reasoningEffort } : {})
  });
  return true;
}

/**
 * Resolve `agentOptions` and fallback model selection for creating or resuming a hidden PM / Quick Q&A Agent.
 * - Preserves/inherits the existing PM segment's valid model when `inheritFromMeta` is enabled.
 * - Prefers a direct fast LLM when global `agentDefaultModel` is missing or points to an external Agent bridge (for PM).
 * - Falls back to live dynamic getters bound to `agentDefaultModel` when no static selection is available at call time.
 */
export async function resolvePmOrQaAgentOptions(
  ctx: HostContext,
  options: {
    readonly kind: 'pm' | 'qa';
    readonly meta?: PmMeta | null;
    readonly inheritFromMeta?: boolean;
  }
): Promise<PmOrQaAgentOptionsResolution> {
  let resolvedModel: ResolvedModelSelection | null = null;
  if (options.kind === 'pm' && options.inheritFromMeta && options.meta) {
    resolvedModel = await resolveExplicitPmModelSelection(ctx, options.meta);
  }

  const defaultsSvc = ctx.get<HostAgentDefaultModelService>('agentDefaultModel');
  const defaults = normalizeSelection(defaultsSvc?.currentSelection());
  if (!resolvedModel) {
    const shouldPreferFastDirect =
      !defaults || (options.kind === 'pm' && isExternalAgentBridgeProviderInContext(ctx, defaults.provider));
    if (shouldPreferFastDirect) {
      resolvedModel = await resolveDirectFastLlmSelection(ctx);
    }
    if (!resolvedModel && defaults) {
      resolvedModel = defaults;
    }
  }

  const agentOptions = resolvedModel
    ? {
        provider: resolvedModel.provider,
        model: resolvedModel.model,
        ...(resolvedModel.reasoningEffort ? { reasoningEffort: resolvedModel.reasoningEffort } : {})
      }
    : defaultsSvc
      ? {
          get provider() {
            return defaultsSvc.currentSelection()?.provider;
          },
          get model() {
            return defaultsSvc.currentSelection()?.model;
          },
          get reasoningEffort() {
            return defaultsSvc.currentSelection()?.reasoningEffort;
          }
        }
      : undefined;

  const modelLabel = resolvedModel ? `${resolvedModel.provider} / ${resolvedModel.model}` : null;
  return {
    ...(agentOptions ? { agentOptions } : {}),
    resolvedModel,
    modelLabel
  };
}

/**
 * Synchronously read the PM session's current live model selection for UI snapshots & preselection.
 */
export function readLivePmModelSelection(
  ctx: HostContext,
  meta: PmMeta | null
): ResolvedModelSelection | null {
  const recorded = readRecordedPmModelSelection(ctx, meta);
  if (recorded) return recorded;

  const parsed = parsePmModelLabel(meta);
  if (parsed) return parsed;

  const defaults = ctx.get<HostAgentDefaultModelService>('agentDefaultModel')?.currentSelection();
  return normalizeSelection(defaults);
}

/**
 * Dynamically resolve the PM session's ACTUAL current model and reasoning effort at dispatch time.
 * Never freezes an old static value when the user switches the PM model live.
 */
export async function resolveCurrentPmModelSelection(
  ctx: HostContext,
  meta: PmMeta | null
): Promise<ResolvedModelSelection | null> {
  const explicit = await resolveExplicitPmModelSelection(ctx, meta);
  if (explicit) return explicit;

  const defaults = ctx.get<HostAgentDefaultModelService>('agentDefaultModel')?.currentSelection();
  return normalizeSelection(defaults);
}

async function isModelSelectionAvailable(
  ctx: HostContext,
  provider: string,
  model: string
): Promise<boolean> {
  const llm = ctx.get<HostLlmService>('llm');
  if (!llm) return false;
  if (typeof llm.isModelInCatalog === 'function') {
    try {
      return await llm.isModelInCatalog(provider, model);
    } catch {
      return false;
    }
  }
  if (typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
    try {
      const providers = llm.listProviders() ?? [];
      if (!providers.some((p) => p.id === provider)) return false;
      const models = await llm.listModels(provider);
      return models.some((m) => m.id === model);
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Resolve the effective model + reasoning effort for a NEW coding desk dispatch.
 * - `follow_pm`: dynamically reads the PM session's current live selection.
 * - `custom`: validates model & reasoning effort against DSH's live catalog; on any invalidity,
 *   returns a clear warning and safely falls back to the PM's current model.
 */
export async function resolveTaskModelForDispatch(
  ctx: HostContext,
  meta: PmMeta | null,
  pref: TaskModelPreference
): Promise<TaskModelDispatchResolution> {
  if (pref.mode === 'follow_pm') {
    const pmSel = await resolveCurrentPmModelSelection(ctx, meta);
    return { selection: pmSel, source: 'follow_pm' };
  }

  const llm = ctx.get<HostLlmService>('llm');
  const available = await isModelSelectionAvailable(ctx, pref.provider, pref.model);
  if (!available) {
    const pmSel = await resolveCurrentPmModelSelection(ctx, meta);
    const fallbackLabel = pmSel ? `（${pmSel.provider} / ${pmSel.model}）` : '';
    return {
      selection: pmSel,
      source: 'fallback_pm',
      warning: `新任务模型偏好「${pref.provider} / ${pref.model}」当前不可用，已自动回退为沿用 PM 模型${fallbackLabel}。`
    };
  }

  if (pref.reasoningEffort && llm && typeof llm.resolveModelInfo === 'function') {
    const info = await llm.resolveModelInfo(pref.provider, pref.model).catch(() => undefined);
    const efforts = info?.reasoning?.efforts ?? [];
    if (efforts.length === 0 || !efforts.some((e) => e.id === pref.reasoningEffort)) {
      const pmSel = await resolveCurrentPmModelSelection(ctx, meta);
      const fallbackLabel = pmSel ? `（${pmSel.provider} / ${pmSel.model}）` : '';
      return {
        selection: pmSel,
        source: 'fallback_pm',
        warning: `新任务推理强度「${pref.reasoningEffort}」不被模型「${pref.provider} / ${pref.model}」支持或已失效，已自动回退为沿用 PM 模型${fallbackLabel}。`
      };
    }
  }

  const candidate: ResolvedModelSelection = {
    provider: pref.provider,
    model: pref.model,
    ...(pref.reasoningEffort ? { reasoningEffort: pref.reasoningEffort } : {})
  };

  if (llm && typeof llm.resolveCallConfig === 'function') {
    try {
      await llm.resolveCallConfig(candidate);
    } catch {
      const pmSel = await resolveCurrentPmModelSelection(ctx, meta);
      const fallbackLabel = pmSel ? `（${pmSel.provider} / ${pmSel.model}）` : '';
      return {
        selection: pmSel,
        source: 'fallback_pm',
        warning: `新任务模型配置「${pref.provider} / ${pref.model}${pref.reasoningEffort ? ` · ${pref.reasoningEffort}` : ''}」校验未通过，已自动回退为沿用 PM 模型${fallbackLabel}。`
      };
    }
  }

  return { selection: candidate, source: 'custom' };
}

/**
 * Apply a resolved model selection ONLY to the newly created coding desk session,
 * without overwriting DSH's global `agentDefaultModel` or touching the PM session.
 */
export async function applyModelSelectionToNewSession(
  ctx: HostContext,
  sessionId: string,
  selection: ResolvedModelSelection
): Promise<boolean> {
  const agents = ctx.get<HostAgentsService>('agents');
  let liveAgent = agents?.get(sessionId);
  const controller = ctx.get<HostSessionControllerService>('sessionController');
  if (!liveAgent && controller && typeof controller.resolveAgent === 'function') {
    const resolved = await controller.resolveAgent(sessionId).catch(() => undefined);
    if (resolved && 'agent' in resolved && resolved.agent) {
      liveAgent = resolved.agent;
    }
  }

  if (liveAgent && typeof liveAgent.model?.select === 'function') {
    liveAgent.model.select({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {})
    });
    return true;
  }

  if (controller && typeof controller.selectModel === 'function') {
    await controller.selectModel({
      sessionId,
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {})
    });
    return true;
  }

  return false;
}
