import type {
  AvailableModelOption,
  TaskModelPreference
} from '../../contracts/office-panel.schema.js';
import { renderIcon } from '../icons.js';
import type { ReactElementLike, ReactRuntime } from '../types.js';

interface PmModelSelectionHint {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

export interface TaskModelPickerProps {
  readonly pmId: string;
  readonly value: TaskModelPreference;
  readonly availableModels: readonly AvailableModelOption[];
  readonly pmModelSelection?: PmModelSelectionHint | null;
  readonly onChange: (next: TaskModelPreference) => void;
}

interface ProviderGroup {
  readonly provider: string;
  readonly providerName: string;
  readonly models: readonly AvailableModelOption[];
}

type CustomTaskModel = Extract<TaskModelPreference, { readonly mode: 'custom' }>;

function groupModelsByProvider(models: readonly AvailableModelOption[]): ProviderGroup[] {
  const byProvider = new Map<string, { providerName: string; models: AvailableModelOption[] }>();
  for (const m of models) {
    let entry = byProvider.get(m.provider);
    if (!entry) {
      entry = { providerName: m.providerName || m.provider, models: [] };
      byProvider.set(m.provider, entry);
    }
    entry.models.push(m);
  }
  return [...byProvider.entries()].map(([provider, info]) => ({
    provider,
    providerName: info.providerName,
    models: info.models
  }));
}

function renderProviderEmblem(React: ReactRuntime, providerId: string, providerName: string, size = 18): ReactElementLike {
  const h = React.createElement;
  const id = `${providerId} ${providerName}`.toLowerCase();

  if (id.includes('deepseek')) {
    return h(
      'svg',
      { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
      h('path', {
        d: 'M4.5 13.5c1.2-3.4 4.4-5.8 8.2-5.8 3.1 0 5.3 1.4 6.8 3.6-.9.3-1.8.2-2.6-.3.3 1.5-.3 3.4-1.8 4.6-2.1 1.7-5.5 2-8.2.5-1.1-.6-1.9-1.5-2.4-2.6z',
        fill: '#4e8ef7'
      }),
      h('circle', { cx: '14.5', cy: '11.2', r: '1.1', fill: '#0f172a' })
    );
  }

  if (id.includes('antigravity') || id.includes('agy') || id.includes('gemini') || id.includes('google')) {
    return h(
      'svg',
      { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
      h('path', {
        d: 'M12 4.2L5.2 19.2h3.4l3.4-7.8 3.4 7.8h3.4L12 4.2z',
        fill: '#60a5fa'
      }),
      h('path', {
        d: 'M12 4.2l3.4 7.8 3.4 7.2h-3.4L12 11.4V4.2z',
        fill: '#34d399',
        opacity: '0.85'
      })
    );
  }

  if (id.includes('anthropic') || id.includes('claude')) {
    return h(
      'svg',
      { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
      h('path', {
        d: 'M5 12v2M8 8.5v7M11 6v12M14 8v8M17 6.5v11M20 10.5v3',
        stroke: '#f43f5e',
        strokeWidth: 2,
        strokeLinecap: 'round'
      })
    );
  }

  if (id.includes('openai') || id.includes('gpt')) {
    return h(
      'svg',
      { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
      h('circle', { cx: '12', cy: '12', r: '7.2', stroke: '#34d399', strokeWidth: 1.8 }),
      h('path', {
        d: 'M12 5v14M6 8.5l12 7M18 8.5l-12 7',
        stroke: '#34d399',
        strokeWidth: 1.4,
        strokeLinecap: 'round'
      })
    );
  }

  if (id.includes('moonshot') || id.includes('kimi')) {
    return h(
      'svg',
      { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
      h('path', {
        d: 'M7 5.5v13M7 12l8.5-6.5M10.5 9.4l6 9.1',
        stroke: '#e2e8f0',
        strokeWidth: 2.1,
        strokeLinecap: 'round',
        strokeLinejoin: 'round'
      }),
      h('circle', { cx: '17.5', cy: '6.5', r: '1.6', fill: '#60a5fa' })
    );
  }

  if (id.includes('alibaba') || id.includes('qwen') || id.includes('dashscope')) {
    return h(
      'svg',
      { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
      h('path', {
        d: 'M8.5 8H6a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h2.5M15.5 8H18a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2.5M9.5 12h5',
        stroke: '#fb923c',
        strokeWidth: 2.1,
        strokeLinecap: 'round'
      })
    );
  }

  const monogram = (providerName || providerId || 'M').trim().slice(0, 1).toUpperCase();
  return h(
    'span',
    { className: 'pm-studio-mp-monogram', 'aria-hidden': 'true' },
    monogram
  );
}

const lastCustomByPmCache = new Map<string, CustomTaskModel>();

export function createTaskModelPicker(React: ReactRuntime) {
  const h = React.createElement;

  return function TaskModelPicker(props: TaskModelPickerProps): ReactElementLike {
    const [pickerOpen, setPickerOpen] = React.useState(false);
    const [searchQuery, setSearchQuery] = React.useState('');
    const [activeProvider, setActiveProvider] = React.useState<string>('');

    const groups = React.useMemo(() => groupModelsByProvider(props.availableModels), [props.availableModels]);
    const isFollowPm = props.value.mode === 'follow_pm';

    const matchedModel = React.useMemo(() => {
      const val = props.value;
      if (val.mode !== 'custom') return null;
      return (
        props.availableModels.find(
          (m) => m.provider === val.provider && m.model === val.model
        ) ?? null
      );
    }, [props.value, props.availableModels]);

    const savedEffort = props.value.mode === 'custom' ? props.value.reasoningEffort : undefined;
    const isModelStale = props.value.mode === 'custom' && !matchedModel;
    const isEffortStale = Boolean(
      props.value.mode === 'custom' &&
        matchedModel &&
        savedEffort &&
        !matchedModel.reasoningEfforts.some((e) => e.id === savedEffort)
    );

    // Remember the latest valid custom selection per PM across tab remounts so toggling 是 -> 否 restores it cleanly
    React.useEffect(() => {
      if (props.value.mode === 'custom' && matchedModel && !isEffortStale) {
        lastCustomByPmCache.set(props.pmId, props.value);
      }
    }, [props.pmId, props.value, matchedModel, isEffortStale]);

    // Sync active provider rail tab with current selection or first available group
    React.useEffect(() => {
      if (groups.length === 0) return;
      if (matchedModel && groups.some((g) => g.provider === matchedModel.provider)) {
        setActiveProvider((cur) => (cur && groups.some((g) => g.provider === cur) ? cur : matchedModel.provider));
        return;
      }
      setActiveProvider((cur) => (cur && groups.some((g) => g.provider === cur) ? cur : groups[0]?.provider ?? ''));
    }, [groups, matchedModel?.provider]);

    // Collapse picker when switching PMs and reset provider focus to that PM's model
    React.useEffect(() => {
      setPickerOpen(false);
      setSearchQuery('');
      if (matchedModel) {
        setActiveProvider(matchedModel.provider);
      } else if (groups[0]) {
        setActiveProvider(groups[0].provider);
      }
    }, [props.pmId]);

    // Collapse picker when returning to follow_pm
    React.useEffect(() => {
      if (isFollowPm) {
        setPickerOpen(false);
        setSearchQuery('');
      }
    }, [isFollowPm]);

    const resolveFallbackCustomSelection = (): CustomTaskModel | null => {
      // 1. Prefer the last valid custom choice for this PM
      const remembered = lastCustomByPmCache.get(props.pmId);
      if (remembered) {
        const stillExists = props.availableModels.find(
          (m) => m.provider === remembered.provider && m.model === remembered.model
        );
        if (stillExists) {
          const validEffort =
            remembered.reasoningEffort &&
            stillExists.reasoningEfforts.some((e) => e.id === remembered.reasoningEffort)
              ? remembered.reasoningEffort
              : stillExists.defaultReasoningEffort ?? stillExists.reasoningEfforts[0]?.id;
          return {
            mode: 'custom',
            provider: stillExists.provider,
            model: stillExists.model,
            ...(validEffort ? { reasoningEffort: validEffort } : {})
          };
        }
      }

      // 2. Otherwise preselect PM's current actual model & reasoning effort
      const pmHint = props.pmModelSelection;
      if (pmHint) {
        const pmMatch = props.availableModels.find(
          (m) => m.provider === pmHint.provider && m.model === pmHint.model
        );
        if (pmMatch) {
          const effort =
            pmHint.reasoningEffort && pmMatch.reasoningEfforts.some((e) => e.id === pmHint.reasoningEffort)
              ? pmHint.reasoningEffort
              : pmMatch.defaultReasoningEffort ?? pmMatch.reasoningEfforts[0]?.id;
          return {
            mode: 'custom',
            provider: pmMatch.provider,
            model: pmMatch.model,
            ...(effort ? { reasoningEffort: effort } : {})
          };
        }
      }

      // 3. Final fallback: first live available model
      const first = props.availableModels[0];
      if (!first) return null;
      const defaultEffort = first.defaultReasoningEffort ?? first.reasoningEfforts[0]?.id;
      return {
        mode: 'custom',
        provider: first.provider,
        model: first.model,
        ...(defaultEffort ? { reasoningEffort: defaultEffort } : {})
      };
    };

    const handleToggleFollowPm = (follow: boolean) => {
      if (follow) {
        setPickerOpen(false);
        setSearchQuery('');
        if (!isFollowPm) {
          props.onChange({ mode: 'follow_pm' });
        }
        return;
      }
      if (!isFollowPm) {
        setPickerOpen(true);
        return;
      }
      const nextCustom = resolveFallbackCustomSelection();
      if (!nextCustom) return;
      setActiveProvider(nextCustom.provider);
      setPickerOpen(true);
      props.onChange(nextCustom);
    };

    const handlePickModel = (target: AvailableModelOption) => {
      const keepEffort =
        savedEffort && target.reasoningEfforts.some((e) => e.id === savedEffort)
          ? savedEffort
          : target.defaultReasoningEffort ?? target.reasoningEfforts[0]?.id;
      const next: CustomTaskModel = {
        mode: 'custom',
        provider: target.provider,
        model: target.model,
        ...(keepEffort ? { reasoningEffort: keepEffort } : {})
      };
      setActiveProvider(target.provider);
      props.onChange(next);
    };

    const handlePickEffort = (effortId: string) => {
      if (!matchedModel) return;
      if (effortId === savedEffort && !isEffortStale) return;
      props.onChange({
        mode: 'custom',
        provider: matchedModel.provider,
        model: matchedModel.model,
        ...(effortId ? { reasoningEffort: effortId } : {})
      });
    };

    const trimmedQuery = searchQuery.trim().toLowerCase();
    const visibleGroups: ProviderGroup[] = React.useMemo(() => {
      if (trimmedQuery) {
        return groups
          .map((g) => ({
            ...g,
            models: g.models.filter((m) =>
              `${m.modelName} ${m.model} ${g.providerName} ${g.provider}`.toLowerCase().includes(trimmedQuery)
            )
          }))
          .filter((g) => g.models.length > 0);
      }
      const selectedGroup = groups.find((g) => g.provider === activeProvider) ?? groups[0];
      return selectedGroup ? [selectedGroup] : [];
    }, [groups, activeProvider, trimmedQuery]);

    const efforts = matchedModel?.reasoningEfforts ?? [];
    const activeEffortId =
      efforts.length > 0
        ? (savedEffort && efforts.some((e) => e.id === savedEffort)
            ? savedEffort
            : matchedModel?.defaultReasoningEffort ?? efforts[0]?.id ?? '')
        : '';
    const activeEffortIdx = Math.max(
      0,
      efforts.findIndex((e) => e.id === activeEffortId)
    );
    const activeEffortLabel = efforts[activeEffortIdx]?.label ?? savedEffort ?? '';
    const sliderRatio = efforts.length <= 1 ? 1 : activeEffortIdx / (efforts.length - 1);
    const sliderFillWidth = `calc(18px + (100% - 18px) * ${sliderRatio.toFixed(4)})`;

    const triggerLabel =
      props.value.mode === 'custom'
        ? matchedModel
          ? matchedModel.modelName
          : `已失效 · ${props.value.model}`
        : '选择模型';
    const triggerProviderName =
      props.value.mode === 'custom'
        ? matchedModel
          ? matchedModel.providerName
          : props.value.provider
        : '';

    return h(
      'div',
      {
        className: `pm-studio-pref-row pm-studio-pref-row-model${isModelStale || isEffortStale ? ' is-stale' : ''}`,
        'data-pm-pref-row': 'taskModel'
      },
      // Line 1: 新任务模型偏好 + 同 PM 模型 [是 | 否]
      h(
        'div',
        { className: 'pm-studio-pref-model-main' },
        h('span', { className: 'pm-studio-pref-name' }, '新任务模型偏好'),
        h(
          'div',
          { className: 'pm-studio-pref-follow-wrap' },
          h('span', { className: 'pm-studio-pref-sublabel' }, '同 PM 模型'),
          h(
            'div',
            { className: 'pm-studio-pb-seg', role: 'group', 'aria-label': '同 PM 模型' },
            h(
              'button',
              {
                type: 'button',
                className: `pm-studio-pb-seg-btn${isFollowPm ? ' active' : ''}`,
                'data-pm-task-model-follow': 'yes',
                'aria-pressed': isFollowPm ? 'true' : 'false',
                onClick: () => handleToggleFollowPm(true)
              },
              '是'
            ),
            h(
              'button',
              {
                type: 'button',
                className: `pm-studio-pb-seg-btn${!isFollowPm ? ' active' : ''}`,
                'data-pm-task-model-follow': 'no',
                'aria-pressed': !isFollowPm ? 'true' : 'false',
                disabled: isFollowPm && props.availableModels.length === 0,
                onClick: () => handleToggleFollowPm(false)
              },
              '否'
            )
          )
        )
      ),

      // Line 2 (only when 同 PM 模型 = 否): Trigger button showing full model name + effort badge
      !isFollowPm
        ? h(
            'button',
            {
              type: 'button',
              className: `pm-studio-model-trigger${pickerOpen ? ' open' : ''}${isModelStale || isEffortStale ? ' stale' : ''}`,
              'data-pm-task-model-trigger': 'true',
              'aria-expanded': pickerOpen ? 'true' : 'false',
              title: `${triggerProviderName} / ${triggerLabel}`,
              onClick: () => setPickerOpen((open) => !open)
            },
            h(
              'span',
              { className: 'pm-studio-model-trigger-left' },
              h(
                'span',
                { className: 'pm-studio-model-trigger-icon' },
                renderProviderEmblem(React, props.value.provider, triggerProviderName, 16)
              ),
              h('span', { className: 'pm-studio-model-trigger-name' }, triggerLabel),
              triggerProviderName
                ? h('span', { className: 'pm-studio-model-trigger-provider' }, triggerProviderName)
                : null
            ),
            h(
              'span',
              { className: 'pm-studio-model-trigger-right' },
              isModelStale || isEffortStale
                ? h('span', { className: 'pm-studio-model-stale-pill' }, '已失效')
                : activeEffortLabel
                  ? h('span', { className: 'pm-studio-model-effort-pill', 'data-pm-trigger-effort': 'true' }, activeEffortLabel)
                  : null,
              renderIcon(React, pickerOpen ? 'chevUp' : 'chevDown', 12, '#8b93a7')
            )
          )
        : null,

      // Line 3 (when picker open & 同 PM 模型 = 否): DSH-style Searchable Provider-Rail Picker + Effort Slider
      !isFollowPm && pickerOpen
        ? h(
            'div',
            { className: 'pm-studio-mp-card', 'data-pm-task-model-picker': 'true' },
            // Top search bar
            h(
              'div',
              { className: 'pm-studio-mp-search' },
              renderIcon(React, 'search', 13, '#7b8294'),
              h('input', {
                type: 'text',
                className: 'pm-studio-mp-search-input',
                placeholder: '搜索所有模型...',
                'aria-label': '搜索所有模型',
                'data-pm-task-model-search': 'true',
                value: searchQuery,
                onInput: (ev: { target: { value: string } }) => setSearchQuery(ev.target.value),
                onChange: (ev: { target: { value: string } }) => setSearchQuery(ev.target.value)
              }),
              searchQuery
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'pm-studio-mp-clear',
                      title: '清空搜索',
                      onClick: () => setSearchQuery('')
                    },
                    renderIcon(React, 'close', 11, '#8b93a7')
                  )
                : null
            ),

            // Middle: Left provider icon rail + Right grouped scrollable model list
            h(
              'div',
              { className: 'pm-studio-mp-body' },
              h(
                'div',
                { className: 'pm-studio-mp-rail', role: 'tablist', 'aria-label': '模型提供方' },
                ...groups.map((g) => {
                  const isActiveRail = !trimmedQuery && g.provider === activeProvider;
                  const ownsSelected = props.value.mode === 'custom' && props.value.provider === g.provider;
                  return h(
                    'button',
                    {
                      key: g.provider,
                      type: 'button',
                      role: 'tab',
                      'aria-selected': isActiveRail ? 'true' : 'false',
                      className: `pm-studio-mp-rail-btn${isActiveRail ? ' active' : ''}`,
                      'data-pm-provider-tab': g.provider,
                      title: g.providerName,
                      onClick: () => {
                        setSearchQuery('');
                        setActiveProvider(g.provider);
                      }
                    },
                    renderProviderEmblem(React, g.provider, g.providerName, 18),
                    ownsSelected ? h('span', { className: 'pm-studio-mp-rail-dot', 'aria-hidden': 'true' }) : null
                  );
                })
              ),
              h(
                'div',
                { className: 'pm-studio-mp-list', role: 'listbox', 'aria-label': '可用模型列表' },
                visibleGroups.length === 0
                  ? h('div', { className: 'pm-studio-mp-empty' }, trimmedQuery ? '未找到匹配模型' : '当前无可用模型')
                  : visibleGroups.map((g) =>
                      h(
                        'div',
                        { key: g.provider, className: 'pm-studio-mp-group', 'data-pm-provider-group': g.provider },
                        h(
                          'div',
                          { className: 'pm-studio-mp-group-head' },
                          h('span', { className: 'pm-studio-mp-group-name' }, g.providerName),
                          h('span', { className: 'pm-studio-mp-group-count' }, String(g.models.length))
                        ),
                        ...g.models.map((m) => {
                          const isSelected =
                            props.value.mode === 'custom' &&
                            props.value.provider === m.provider &&
                            props.value.model === m.model;
                          return h(
                            'button',
                            {
                              key: `${m.provider}:::${m.model}`,
                              type: 'button',
                              role: 'option',
                              'aria-selected': isSelected ? 'true' : 'false',
                              className: `pm-studio-mp-item${isSelected ? ' active' : ''}`,
                              'data-pm-model-option': `${m.provider}:::${m.model}`,
                              title: `${g.providerName} · ${m.modelName} (${m.model})`,
                              onClick: () => handlePickModel(m)
                            },
                            h('span', { className: 'pm-studio-mp-item-name' }, m.modelName),
                            isSelected
                              ? h(
                                  'span',
                                  { className: 'pm-studio-mp-item-check', 'aria-hidden': 'true' },
                                  renderIcon(React, 'check', 13, '#60a5fa')
                                )
                              : null
                          );
                        })
                      )
                    )
              )
            ),

            // Bottom reasoning effort slider (ONLY when selected model supports reasoning efforts)
            efforts.length > 0
              ? h(
                  'div',
                  { className: 'pm-studio-mp-effort', 'data-pm-task-effort-slider': 'true' },
                  h(
                    'span',
                    { className: 'pm-studio-mp-effort-label', 'data-pm-task-effort-label': 'true' },
                    activeEffortLabel
                  ),
                  h(
                    'div',
                    { className: 'pm-studio-mp-slider-wrap' },
                    h('div', {
                      className: 'pm-studio-mp-slider-fill',
                      style: { width: sliderFillWidth }
                    }),
                    h(
                      'div',
                      { className: 'pm-studio-mp-slider-ticks', 'aria-hidden': 'true' },
                      ...efforts.map((e, idx) =>
                        h('span', {
                          key: e.id,
                          className: `pm-studio-mp-slider-tick${idx <= activeEffortIdx ? ' lit' : ''}`
                        })
                      )
                    ),
                    h('input', {
                      type: 'range',
                      className: 'pm-studio-mp-slider-input',
                      'aria-label': '推理强度',
                      'data-pm-task-effort-range': 'true',
                      min: 0,
                      max: Math.max(0, efforts.length - 1),
                      step: 1,
                      value: activeEffortIdx,
                      onInput: (ev: { target: { value: string } }) => {
                        const idx = Number(ev.target.value);
                        const chosen = efforts[idx];
                        if (chosen) handlePickEffort(chosen.id);
                      },
                      onChange: (ev: { target: { value: string } }) => {
                        const idx = Number(ev.target.value);
                        const chosen = efforts[idx];
                        if (chosen) handlePickEffort(chosen.id);
                      }
                    })
                  )
                )
              : null
          )
        : null,

      // Stale / unavailable model or effort warning
      !isFollowPm && (isModelStale || isEffortStale)
        ? h(
            'div',
            { className: 'pm-studio-pref-stale-note', 'data-pm-task-model-stale': 'true' },
            renderIcon(React, 'alert', 12, '#facc15'),
            h(
              'span',
              null,
              isModelStale
                ? '所选模型当前不可用，派发新任务时将自动回退沿用 PM 模型'
                : '所选推理档位已失效，派发新任务时将自动回退沿用 PM 模型'
            )
          )
        : null
    );
  };
}
