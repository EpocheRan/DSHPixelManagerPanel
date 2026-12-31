import type {
  AvailableModelOption,
  ModelSelection,
  TaskModelPreference
} from '../../contracts/office-panel.schema.js';
import { renderIcon } from '../icons.js';
import { renderProviderIcon } from '../provider-icons.js';
import type { ReactElementLike, ReactRuntime } from '../types.js';

export interface TaskModelPickerProps {
  readonly pmId: string;
  readonly value: TaskModelPreference;
  readonly availableModels: readonly AvailableModelOption[];
  readonly pmModelSelection?: ModelSelection | null;
  readonly scope?: 'global' | 'project';
  readonly inheritGlobal?: boolean;
  readonly globalValue?: TaskModelPreference;
  readonly onInheritGlobal?: () => void;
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

const lastCustomByPmCache = new Map<string, CustomTaskModel>();

export function createTaskModelPicker(React: ReactRuntime) {
  const h = React.createElement;

  return function TaskModelPicker(props: TaskModelPickerProps): ReactElementLike {
    const [pickerOpen, setPickerOpen] = React.useState(false);
    const [searchQuery, setSearchQuery] = React.useState('');
    const [activeProvider, setActiveProvider] = React.useState<string>('');

    const groups = React.useMemo(() => groupModelsByProvider(props.availableModels), [props.availableModels]);
    const isProjectScope = props.scope === 'project';
    const isInheritGlobal = isProjectScope && props.inheritGlobal === true;
    const isCustomActive = !isInheritGlobal && props.value.mode === 'custom';
    const isFollowPm = !isInheritGlobal && props.value.mode === 'follow_pm';

    const matchedModel = React.useMemo(() => {
      const val = props.value;
      if (val.mode !== 'custom') return null;
      return (
        props.availableModels.find(
          (m) => m.provider === val.provider && m.model === val.model
        ) ?? null
      );
    }, [props.value, props.availableModels]);

    const matchedGlobalModel = React.useMemo(() => {
      const gv = props.globalValue;
      if (!gv || gv.mode !== 'custom') return null;
      return (
        props.availableModels.find(
          (m) => m.provider === gv.provider && m.model === gv.model
        ) ?? null
      );
    }, [props.globalValue, props.availableModels]);

    const matchedPmModel = React.useMemo(() => {
      const pm = props.pmModelSelection;
      if (!pm) return null;
      return (
        props.availableModels.find(
          (m) => m.provider === pm.provider && m.model === pm.model
        ) ?? null
      );
    }, [props.pmModelSelection, props.availableModels]);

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

    // Collapse picker when returning to follow_pm or inheritGlobal
    React.useEffect(() => {
      if (!isCustomActive) {
        setPickerOpen(false);
        setSearchQuery('');
      }
    }, [isCustomActive]);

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
      if (isCustomActive) {
        return;
      }
      const nextCustom =
        isInheritGlobal && props.globalValue?.mode === 'custom' && matchedGlobalModel
          ? props.globalValue
          : resolveFallbackCustomSelection();
      if (!nextCustom) return;
      setActiveProvider(nextCustom.provider);
      setPickerOpen(false);
      props.onChange(nextCustom);
    };

    const handleSelectGlobal = () => {
      setPickerOpen(false);
      setSearchQuery('');
      if (!isInheritGlobal) {
        props.onInheritGlobal?.();
      }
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

    const pmProviderName = props.pmModelSelection
      ? (matchedPmModel?.providerName ?? props.pmModelSelection.provider)
      : '';
    const pmEffortLabel = props.pmModelSelection?.reasoningEffort
      ? (matchedPmModel?.reasoningEfforts.find((e) => e.id === props.pmModelSelection!.reasoningEffort)?.label ??
          props.pmModelSelection.reasoningEffort)
      : '';
    const pmSummaryLabel = props.pmModelSelection
      ? `${matchedPmModel ? matchedPmModel.modelName : props.pmModelSelection.model}${
          pmEffortLabel ? ` · ${pmEffortLabel}` : ''
        }`
      : '';

    const globalEffortLabel =
      props.globalValue && props.globalValue.mode === 'custom' && props.globalValue.reasoningEffort
        ? (matchedGlobalModel?.reasoningEfforts.find(
            (e) => e.id === (props.globalValue as CustomTaskModel).reasoningEffort
          )?.label ?? props.globalValue.reasoningEffort)
        : '';

    const globalSummaryLabel =
      props.globalValue && props.globalValue.mode === 'custom'
        ? `${matchedGlobalModel ? matchedGlobalModel.modelName : props.globalValue.model}${
            globalEffortLabel ? ` · ${globalEffortLabel}` : ''
          }`
        : isProjectScope && pmSummaryLabel
          ? `跟随 PM（${pmSummaryLabel}）`
          : '跟随 PM 模型';

    return h(
      'div',
      {
        className: `pm-studio-pref-row pm-studio-pref-row-model${isCustomActive && (isModelStale || isEffortStale) ? ' is-stale' : ''}`,
        'data-pm-pref-row': 'taskModel'
      },
      // Line 1: 新任务模型偏好 + mode toggle
      h(
        'div',
        { className: 'pm-studio-pref-model-main' },
        h(
          'div',
          { className: 'pm-studio-pref-label-col' },
          h('span', { className: 'pm-studio-pref-name' }, '新任务模型偏好'),
          h(
            'span',
            { className: 'pm-studio-pref-desc' },
            isProjectScope ? '仅对本项目新派发的开发工位生效' : '全局默认，单个项目也可单独覆盖'
          )
        ),
        isProjectScope
          ? h(
              'div',
              { className: 'pm-studio-pb-seg', role: 'group', 'aria-label': '项目新任务模型偏好' },
              h(
                'button',
                {
                  type: 'button',
                  className: `pm-studio-pb-seg-btn${isFollowPm ? ' active' : ''}`,
                  'data-pm-task-model-follow': 'yes',
                  'aria-pressed': isFollowPm ? 'true' : 'false',
                  onClick: () => handleToggleFollowPm(true)
                },
                '跟随 PM'
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: `pm-studio-pb-seg-btn${isInheritGlobal ? ' active' : ''}`,
                  'data-pm-task-model-follow': 'global',
                  'aria-pressed': isInheritGlobal ? 'true' : 'false',
                  onClick: handleSelectGlobal
                },
                '全局设置'
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: `pm-studio-pb-seg-btn${isCustomActive ? ' active' : ''}`,
                  'data-pm-task-model-follow': 'no',
                  'aria-pressed': isCustomActive ? 'true' : 'false',
                  disabled: !isCustomActive && props.availableModels.length === 0,
                  onClick: () => handleToggleFollowPm(false)
                },
                '自定义'
              )
            )
          : h(
              'div',
              { className: 'pm-studio-pb-seg', role: 'group', 'aria-label': '新任务模型偏好' },
              h(
                'button',
                {
                  type: 'button',
                  className: `pm-studio-pb-seg-btn${isFollowPm ? ' active' : ''}`,
                  'data-pm-task-model-follow': 'yes',
                  'aria-pressed': isFollowPm ? 'true' : 'false',
                  onClick: () => handleToggleFollowPm(true)
                },
                '跟随 PM'
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: `pm-studio-pb-seg-btn${isCustomActive ? ' active' : ''}`,
                  'data-pm-task-model-follow': 'no',
                  'aria-pressed': isCustomActive ? 'true' : 'false',
                  disabled: !isCustomActive && props.availableModels.length === 0,
                  onClick: () => handleToggleFollowPm(false)
                },
                '自定义'
              )
            )
      ),

      // Project scope read-only summary when inheriting global or following PM
      isProjectScope && isInheritGlobal
        ? h(
            'div',
            { className: 'pm-studio-model-inherit-note', 'data-pm-task-model-inherit': 'global' },
            props.globalValue?.mode === 'custom'
              ? renderProviderIcon(
                  React,
                  props.globalValue.provider,
                  matchedGlobalModel?.providerName ?? props.globalValue.provider,
                  14
                )
              : props.pmModelSelection
                ? renderProviderIcon(React, props.pmModelSelection.provider, pmProviderName, 14)
                : null,
            h('span', null, `当前沿用全局设置：${globalSummaryLabel}`)
          )
        : isProjectScope && isFollowPm && props.pmModelSelection
          ? h(
              'div',
              { className: 'pm-studio-model-inherit-note', 'data-pm-task-model-inherit': 'pm' },
              renderProviderIcon(React, props.pmModelSelection.provider, pmProviderName, 14),
              h('span', null, `新任务固定跟随本项目 PM：${pmSummaryLabel}`)
            )
          : null,

      // Line 2 (only when 自定义): Trigger button showing full model name + effort badge
      isCustomActive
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
                renderProviderIcon(
                  React,
                  props.value.mode === 'custom' ? props.value.provider : '',
                  triggerProviderName,
                  18
                )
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

      // Line 3 (when picker open & 自定义): DSH-style Searchable Provider-Rail Picker + Effort Slider
      isCustomActive && pickerOpen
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
                    renderProviderIcon(React, g.provider, g.providerName, 24),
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
                          h(
                            'span',
                            { className: 'pm-studio-mp-group-title' },
                            renderProviderIcon(React, g.provider, g.providerName, 16),
                            h('span', { className: 'pm-studio-mp-group-name' }, g.providerName)
                          ),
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
