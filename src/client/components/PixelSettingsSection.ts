import type {
  AvailableModelOption,
  PmPreferences,
  StudioSnapshot,
  TaskModelPreference
} from '../../contracts/office-panel.schema.js';
import * as api from '../api.js';
import { renderIcon } from '../icons.js';
import {
  loadStudioUiState,
  setPmHistorySegmentBannerDismissed,
  subscribeStudioUiState
} from '../studio-ui-state.js';
import type { ReactElementLike, ReactRuntime } from '../types.js';
import { createTaskModelPicker } from './TaskModelPicker.js';

type ScalarPrefKey = Exclude<keyof PmPreferences, 'taskModel' | 'workDays' | 'workStartHour' | 'workEndHour'>;

type PrefGroupId = 'coding' | 'desk' | 'archive' | 'pm';

interface PrefControlDef {
  readonly group: PrefGroupId;
  readonly key: ScalarPrefKey;
  readonly label: string;
  readonly hint?: string;
  readonly control: 'segmented' | 'select' | 'number';
  readonly defaultValue?: string | number;
  readonly min?: number;
  readonly max?: number;
  readonly unit?: string;
  readonly options?: readonly { readonly value: string | number; readonly label: string }[];
}

const DEFAULT_CLIENT_GLOBAL_PREFS: PmPreferences = {
  isolation: 'worktree',
  mergePolicy: 'auto_green',
  archivePolicy: 'rounds',
  autoArchiveDigestNotice: 'show',
  deskIdleOffMinutes: 20,
  workRoundGapHours: 5,
  roundSweepGraceMinutes: 30,
  workDays: [1, 2, 3, 4, 5],
  workStartHour: 9,
  workEndHour: 18,
  pmRollover: 'day_and_ctx',
  maxAutoContinuations: 2,
  directOverrideNotify: 'cc_only',
  maxConcurrentDesks: 6,
  pmToolPolicy: 'full_access',
  taskModel: { mode: 'follow_pm' }
};

const PREF_CONTROLS: readonly PrefControlDef[] = [
  // Group 1: 开发与代码管理
  {
    group: 'coding',
    key: 'isolation',
    label: '策略隔离代码',
    hint: '由通用调度 V2 策略自动决定：Git 改码走独立 Worktree 分支，只读与独立产物走主目录',
    control: 'segmented',
    options: [
      { value: 'worktree', label: '策略隔离' },
      { value: 'shared', label: '共用主目录' }
    ]
  },
  {
    group: 'coding',
    key: 'mergePolicy',
    label: '分支合并方式',
    hint: '每次问我：点合并遇冲突 PM 自动派发解冲突；自动合并：测试通过后自动提交并合回主分支，遇冲突自动解决',
    control: 'segmented',
    options: [
      { value: 'confirm', label: '每次问我' },
      { value: 'auto_green', label: '自动合并' }
    ]
  },
  // Group 2: 虚拟工作室 · 并发上限与小人离场（不动侧栏归档）
  {
    group: 'desk',
    key: 'maxConcurrentDesks',
    label: '最大并发工位',
    hint: '单个项目同时在工位运行的马仔上限，超出后自动按优先级进入排队队列，完工即自动补位',
    control: 'number',
    defaultValue: 6,
    min: 1,
    unit: '个'
  },
  {
    group: 'desk',
    key: 'deskIdleOffMinutes',
    label: '工位小人停留时长',
    hint: '任务完成并已读后，小人在画布保留一会儿方便原地追问，到点撤下画布（仍留侧栏直到归档）；桌旁调研小兄弟交卷后默认 10 分钟离场',
    control: 'segmented',
    defaultValue: 20,
    options: [
      { value: 0, label: '立即撤下' },
      { value: 10, label: '10 分钟' },
      { value: 20, label: '20 分钟' },
      { value: 30, label: '30 分钟' },
      { value: 60, label: '60 分钟' }
    ]
  },
  // Group 3: 会话管理（自动归档、续写与新任务模型）
  {
    group: 'archive',
    key: 'archivePolicy',
    label: 'PM 派出会话自动归档',
    hint: '只自动收 PM 派出的已完成无欠账会话（无运行/报错/待审批/未合并代码/置顶）；你手开的会话只给建议绝不自动收',
    control: 'segmented',
    options: [
      { value: 'rounds', label: '开启' },
      { value: 'manual', label: '全手动' }
    ]
  },
  {
    group: 'archive',
    key: 'roundSweepGraceMinutes',
    label: '完结后多久自动归档',
    hint: '单条 PM 会话完结、无欠账且无人再互动满此时长后自动软归档（随时可恢复），持续跟 PM 对话也会自动保持侧栏清爽',
    control: 'segmented',
    defaultValue: 30,
    options: [
      { value: 15, label: '15 分钟' },
      { value: 30, label: '30 分钟' },
      { value: 60, label: '1 小时' },
      { value: 120, label: '2 小时' }
    ]
  },
  {
    group: 'archive',
    key: 'autoArchiveDigestNotice',
    label: '自动收纳回执提示',
    hint: '后台自动归档旧会话后是否在对话顶部弹出回执卡；隐藏后仍安全归档，可随时在「项目状态 → 最近自动归档」恢复',
    control: 'segmented',
    defaultValue: 'show',
    options: [
      { value: 'show', label: '显示' },
      { value: 'hide', label: '隐藏' }
    ]
  },
  {
    group: 'archive',
    key: 'maxAutoContinuations',
    label: '输出截断自动续写',
    hint: '工作区会话单轮回复触及输出 token 上限时自动断点续写次数上限，耗尽后转人工与 PM 处理',
    control: 'segmented',
    defaultValue: 2,
    options: [
      { value: 0, label: '关闭' },
      { value: 2, label: '2 次' },
      { value: 3, label: '3 次' }
    ]
  },
  // Group 4: PM 自身行为（换段、直聊回传与权限）
  {
    group: 'pm',
    key: 'pmRollover',
    label: 'PM 自动换新段',
    hint: '后台悄悄换新隐藏段，对话不断流；压缩由 DSH 自动完成',
    control: 'segmented',
    options: [
      { value: 'day_and_ctx', label: '下班+聊满都换' },
      { value: 'ctx_only', label: '只看聊满' }
    ]
  },
  {
    group: 'pm',
    key: 'workRoundGapHours',
    label: '离岗多久算收工换段',
    hint: '整个项目超过这段时间没发消息，PM 在「下班+聊满都换」下后台悄悄换新上下文段（不影响单条已完结工位自动归档）',
    control: 'segmented',
    defaultValue: 5,
    options: [
      { value: 3, label: '3 小时' },
      { value: 5, label: '5 小时' },
      { value: 8, label: '8 小时' },
      { value: 12, label: '12 小时' }
    ]
  },
  {
    group: 'pm',
    key: 'directOverrideNotify',
    label: '直聊回传方式',
    hint: '你跳过 PM 直接在工位会话追问完结后，PM 的同步方式：静默抄送仅写入账本不打扰，汇报摘要会主动唤醒 PM 汇总',
    control: 'segmented',
    defaultValue: 'cc_only',
    options: [
      { value: 'cc_only', label: '静默抄送' },
      { value: 'brief_summary', label: '汇报摘要' }
    ]
  },
  {
    group: 'pm',
    key: 'pmToolPolicy',
    label: 'PM 工具权限',
    hint: '默认继承 DSH 完整工具权限（无插件层硬拦截），切为「仅调度」后仅开放 pixel_pm_studio；外部 Agent 桥接反代若关闭 forwardSystemPrompt，插件会自动注入轻量防失忆红线，桥接内置工具边界仍由桥接插件自身控制',
    control: 'segmented',
    options: [
      { value: 'full_access', label: '完全权限' },
      { value: 'dispatcher_only', label: '仅调度' }
    ]
  }
];

const WEEKDAY_ITEMS: readonly { readonly day: number; readonly short: string; readonly full: string }[] = [
  { day: 1, short: '一', full: '周一' },
  { day: 2, short: '二', full: '周二' },
  { day: 3, short: '三', full: '周三' },
  { day: 4, short: '四', full: '周四' },
  { day: 5, short: '五', full: '周五' },
  { day: 6, short: '六', full: '周六' },
  { day: 7, short: '日', full: '周日' }
];

function formatHourLabel(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

function summarizeWorkSchedule(workDays: readonly number[], startHour: number, endHour: number): string {
  const sorted = [...new Set(workDays)].sort((a, b) => a - b);
  const restDays = WEEKDAY_ITEMS.filter((w) => !sorted.includes(w.day)).map((w) => w.full);
  let dayDesc: string;
  if (sorted.join(',') === '1,2,3,4,5') dayDesc = '周一至周五';
  else if (sorted.join(',') === '1,2,3,4,5,6') dayDesc = '周一至周六（996）';
  else if (sorted.length === 7) dayDesc = '每天';
  else dayDesc = sorted.map((d) => WEEKDAY_ITEMS.find((w) => w.day === d)?.full ?? '').filter(Boolean).join('、');
  const restText = restDays.length > 0 ? `${restDays.join('/')}休息 · 用于 PM 收工换段与休息日建议停表` : '全周排班 · 用于 PM 收工换段';
  return `当前作息：${dayDesc} ${formatHourLabel(startHour)}–${formatHourLabel(endHour)}（${restText}）`;
}

export function createPixelSettingsIcon(React: ReactRuntime) {
  const h = React.createElement;
  return function PixelSettingsIcon(props: Record<string, unknown>): ReactElementLike {
    const size = typeof props['size'] === 'number' && props['size'] > 0 ? props['size'] : 16;
    return h(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '5 5 26 26',
        fill: 'none',
        'aria-hidden': true,
        style: { display: 'inline-block', flexShrink: 0, verticalAlign: 'middle' }
      },
      h(
        'defs',
        null,
        h(
          'linearGradient',
          { id: 'pm-nav-studio-body', x1: '18', y1: '7.5', x2: '18', y2: '24', gradientUnits: 'userSpaceOnUse' },
          h('stop', { offset: '0%', stopColor: '#74BDFF' }),
          h('stop', { offset: '100%', stopColor: '#4967E8' })
        ),
        h(
          'linearGradient',
          { id: 'pm-nav-studio-desk', x1: '11.5', y1: '27.6', x2: '24.5', y2: '27.6', gradientUnits: 'userSpaceOnUse' },
          h('stop', { offset: '0%', stopColor: '#3ECFD4' }),
          h('stop', { offset: '100%', stopColor: '#30ACE8' })
        )
      ),
      h('rect', { x: 7, y: 7.5, width: 22, height: 16.5, rx: 4.8, fill: 'url(#pm-nav-studio-body)' }),
      h('rect', { x: 12.3, y: 13.35, width: 3.2, height: 4.8, rx: 1.35, fill: '#FFFFFF' }),
      h('rect', { x: 20.5, y: 13.35, width: 3.2, height: 4.8, rx: 1.35, fill: '#FFFFFF' }),
      h('rect', { x: 11.5, y: 26.3, width: 13, height: 2.6, rx: 1.3, fill: 'url(#pm-nav-studio-desk)' })
    );
  };
}

export function createPixelSettingsSection(React: ReactRuntime) {
  const h = React.createElement;
  const TaskModelPicker = createTaskModelPicker(React);

  return function PixelSettingsSection(): ReactElementLike {
    const [globalPrefs, setGlobalPrefs] = React.useState<PmPreferences>(DEFAULT_CLIENT_GLOBAL_PREFS);
    const [historyBannerDismissed, setHistoryBannerDismissed] = React.useState<boolean>(() =>
      Boolean(loadStudioUiState().pmHistorySegmentBannerDismissed)
    );
    const [availableModels, setAvailableModels] = React.useState<readonly AvailableModelOption[]>([]);
    const [loading, setLoading] = React.useState<boolean>(true);
    const [savedNotice, setSavedNotice] = React.useState<string | null>(null);
    const [errorMsg, setErrorMsg] = React.useState<string | null>(null);
    const [numberDrafts, setNumberDrafts] = React.useState<Readonly<Record<string, string>>>({});
    const noticeTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

    const flashNotice = React.useCallback((text: string) => {
      setSavedNotice(text);
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = setTimeout(() => {
        setSavedNotice(null);
        noticeTimerRef.current = null;
      }, 2200);
    }, []);

    React.useEffect(() => {
      const unsubscribeUi = subscribeStudioUiState((nextState) => {
        setHistoryBannerDismissed(Boolean(nextState.pmHistorySegmentBannerDismissed));
      });
      return () => {
        unsubscribeUi();
        if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      };
    }, []);

    const applyFromSnapshot = React.useCallback((snap: StudioSnapshot | undefined) => {
      if (!snap) return;
      if (snap.globalPreferences) {
        setGlobalPrefs(snap.globalPreferences);
      }
      if (Array.isArray(snap.availableModels)) {
        setAvailableModels(snap.availableModels);
      }
    }, []);

    React.useEffect(() => {
      let alive = true;
      void api
        .fetchAvailableModels()
        .then((res) => {
          if (!alive) return;
          if (Array.isArray(res.models)) {
            setAvailableModels(res.models);
          }
          if (res.snapshot) {
            applyFromSnapshot(res.snapshot);
          }
          setErrorMsg(null);
        })
        .catch(() =>
          api
            .fetchStudioSnapshot()
            .then((snap) => {
              if (!alive) return;
              applyFromSnapshot(snap);
              setErrorMsg(null);
            })
            .catch((err) => {
              if (!alive) return;
              setErrorMsg(err instanceof Error ? err.message : '加载全局配置失败');
            })
        )
        .finally(() => {
          if (alive) setLoading(false);
        });

      const unsubscribe = api.subscribeStudioSnapshot((snap) => {
        if (!alive) return;
        applyFromSnapshot(snap);
      });
      return () => {
        alive = false;
        unsubscribe();
      };
    }, [applyFromSnapshot]);

    const applyPatch = React.useCallback(
      (patch: Partial<PmPreferences>, label = '已保存') => {
        setGlobalPrefs((cur) => ({ ...cur, ...patch }));
        setErrorMsg(null);
        void api
          .updateGlobalPmPreferences(patch, true)
          .then((res) => {
            if (res.globalPreferences) {
              setGlobalPrefs(res.globalPreferences);
            } else if (res.snapshot) {
              applyFromSnapshot(res.snapshot);
            }
            flashNotice(label);
          })
          .catch((err) => {
            setErrorMsg(err instanceof Error ? err.message : '保存失败');
          });
      },
      [applyFromSnapshot, flashNotice]
    );

    const effectiveWorkDays = globalPrefs.workDays ?? [1, 2, 3, 4, 5];
    const effectiveStartHour = globalPrefs.workStartHour ?? 9;
    const effectiveEndHour = globalPrefs.workEndHour ?? 18;
    const effectiveTaskModel: TaskModelPreference = globalPrefs.taskModel ?? { mode: 'follow_pm' };

    const sortedDaysKey = [...new Set(effectiveWorkDays)].sort((a, b) => a - b).join(',');
    const isStandard5d = sortedDaysKey === '1,2,3,4,5' && effectiveStartHour === 9 && effectiveEndHour === 18;
    const is996 = sortedDaysKey === '1,2,3,4,5,6' && effectiveStartHour === 9 && effectiveEndHour === 21;
    const isAllWeek = sortedDaysKey === '1,2,3,4,5,6,7';

    const codingControls = PREF_CONTROLS.filter((c) => c.group === 'coding');
    const deskControls = PREF_CONTROLS.filter((c) => c.group === 'desk');
    const archiveControls = PREF_CONTROLS.filter((c) => c.group === 'archive');
    const pmControls = PREF_CONTROLS.filter((c) => c.group === 'pm');

    const renderPrefRow = (ctrl: PrefControlDef) => {
      const effective = globalPrefs[ctrl.key] ?? ctrl.defaultValue;
      const options = ctrl.options ?? [];
      const commitNumberDraft = (rawText: string) => {
        const min = ctrl.min ?? 1;
        const max = ctrl.max;
        const fallback = typeof ctrl.defaultValue === 'number' ? ctrl.defaultValue : min;
        const parsed = Number.parseInt(rawText.trim(), 10);
        const clamped = Number.isFinite(parsed)
          ? Math.max(min, max !== undefined ? Math.min(max, parsed) : parsed)
          : fallback;
        setNumberDrafts((cur) => {
          if (!(ctrl.key in cur)) return cur;
          const next = { ...cur };
          delete next[ctrl.key];
          return next;
        });
        if (clamped !== effective) {
          applyPatch({ [ctrl.key]: clamped } as Partial<PmPreferences>);
        }
      };
      return h(
        'div',
        { key: ctrl.key, className: 'pm-studio-pref-row pm-settings-row', 'data-pref-key': ctrl.key },
        h(
          'div',
          { className: 'pm-studio-pref-label-col' },
          h('span', { className: 'pm-studio-pref-name' }, ctrl.label),
          ctrl.hint ? h('span', { className: 'pm-studio-pref-desc' }, ctrl.hint) : null
        ),
        ctrl.control === 'number'
          ? h(
              'div',
              { className: 'pm-studio-num-wrap' },
              h('input', {
                type: 'number',
                className: 'pm-studio-num-input',
                'data-pref-number-input': ctrl.key,
                'aria-label': ctrl.label,
                min: ctrl.min,
                max: ctrl.max,
                step: 1,
                inputMode: 'numeric',
                value: numberDrafts[ctrl.key] ?? String(effective ?? ctrl.defaultValue ?? ''),
                onChange: (ev: { target: { value: string } }) => {
                  const val = ev.target.value;
                  setNumberDrafts((cur) => ({ ...cur, [ctrl.key]: val }));
                },
                onBlur: (ev: { target: { value: string } }) => {
                  commitNumberDraft(ev.target.value);
                },
                onKeyDown: (ev: { key: string; target: { value: string; blur?: () => void } }) => {
                  if (ev.key === 'Enter') {
                    commitNumberDraft(ev.target.value);
                    ev.target.blur?.();
                  } else if (ev.key === 'Escape') {
                    setNumberDrafts((cur) => {
                      if (!(ctrl.key in cur)) return cur;
                      const next = { ...cur };
                      delete next[ctrl.key];
                      return next;
                    });
                    ev.target.blur?.();
                  }
                }
              }),
              ctrl.unit ? h('span', { className: 'pm-studio-num-unit' }, ctrl.unit) : null
            )
          : ctrl.control === 'segmented'
            ? h(
                'div',
                { className: 'pm-studio-pb-seg', role: 'group', 'aria-label': ctrl.label },
                ...options.map((o) =>
                  h(
                    'button',
                    {
                      key: String(o.value),
                      type: 'button',
                      className: `pm-studio-pb-seg-btn${effective === o.value ? ' active' : ''}`,
                      'aria-pressed': effective === o.value ? 'true' : 'false',
                      'data-pref-option': `${ctrl.key}:${String(o.value)}`,
                      onClick: () => applyPatch({ [ctrl.key]: o.value } as Partial<PmPreferences>)
                    },
                    o.label
                  )
                )
              )
            : h(
                'select',
                {
                  className: 'pm-studio-select',
                  value: String(effective ?? ''),
                  onChange: (ev: { target: { value: string } }) =>
                    applyPatch({ [ctrl.key]: ev.target.value } as Partial<PmPreferences>)
                },
                ...options.map((o) => h('option', { key: String(o.value), value: String(o.value) }, o.label))
              )
      );
    };

    return h(
      'div',
      { className: 'pm-settings-page', 'data-pixel-settings-page': 'true' },
      h(
        'div',
        { className: 'pm-settings-head' },
        h(
          'div',
          { className: 'pm-settings-title-wrap' },
          h('h2', { className: 'pm-settings-title' }, '虚拟工作室'),
          h('p', { className: 'pm-settings-sub' }, '全局 PM 协作偏好，修改后立即对所有工作区生效')
        ),
        savedNotice
          ? h(
              'div',
              { className: 'pm-settings-actions' },
              h(
                'span',
                { className: 'pm-studio-saved-tag', 'data-pm-pref-saved': 'true' },
                renderIcon(React, 'check', 11, '#34d399'),
                savedNotice
              )
            )
          : null
      ),
      errorMsg ? h('div', { className: 'pm-settings-error' }, errorMsg) : null,
      loading
        ? h('div', { className: 'pm-settings-loading' }, '正在加载全局协作偏好…')
        : h(
            'div',
            { className: 'pm-settings-groups' },
            // 1. 开发与代码管理
            h(
              'section',
              { className: 'pm-settings-section', 'data-pref-group': 'coding' },
              h(
                'div',
                { className: 'pm-settings-sec-hd' },
                h('span', { className: 'pm-settings-sec-title' }, '开发与代码管理'),
                h('span', { className: 'pm-settings-sec-sub' }, '工位怎么隔离代码与合分支')
              ),
              h(
                'div',
                { className: 'pm-settings-card' },
                ...codingControls.map(renderPrefRow)
              )
            ),
            // 2. 虚拟工作室
            h(
              'section',
              { className: 'pm-settings-section', 'data-pref-group': 'desk' },
              h(
                'div',
                { className: 'pm-settings-sec-hd' },
                h('span', { className: 'pm-settings-sec-title' }, '虚拟工作室'),
                h('span', { className: 'pm-settings-sec-sub' }, '控制工位并发上限与像素画布小人停留时长，不影响侧栏归档')
              ),
              h('div', { className: 'pm-settings-card' }, ...deskControls.map(renderPrefRow))
            ),
            // 3. 会话管理
            h(
              'section',
              { className: 'pm-settings-section', 'data-pref-group': 'archive' },
              h(
                'div',
                { className: 'pm-settings-sec-hd' },
                h('span', { className: 'pm-settings-sec-title' }, '会话管理'),
                h('span', { className: 'pm-settings-sec-sub' }, '管理会话自动归档、截断续写与新任务默认模型')
              ),
              h(
                'div',
                { className: 'pm-settings-card' },
                ...archiveControls.map(renderPrefRow),
                h(TaskModelPicker, {
                  pmId: '__global__',
                  value: effectiveTaskModel,
                  availableModels,
                  pmModelSelection: null,
                  onChange: (next) => applyPatch({ taskModel: next })
                })
              )
            ),
            // 4. PM 自身行为
            h(
              'section',
              { className: 'pm-settings-section', 'data-pref-group': 'pm' },
              h(
                'div',
                { className: 'pm-settings-sec-hd' },
                h('span', { className: 'pm-settings-sec-title' }, 'PM 自身行为'),
                h('span', { className: 'pm-settings-sec-sub' }, '管 PM 收工换段、直聊回传和工具权限')
              ),
              h(
                'div',
                { className: 'pm-settings-card' },
                ...pmControls.map(renderPrefRow),
                h(
                  'div',
                  {
                    key: 'pmHistorySegmentBanner',
                    className: 'pm-studio-pref-row pm-settings-row',
                    'data-pref-key': 'pmHistorySegmentBanner'
                  },
                  h(
                    'div',
                    { className: 'pm-studio-pref-label-col' },
                    h('span', { className: 'pm-studio-pref-name' }, 'PM 历史分段提示条'),
                    h(
                      'span',
                      { className: 'pm-studio-pref-desc' },
                      '对话过长自动分段时在顶部显示上一段摘要提示；隐藏后不删除历史，仍可在「项目状态 → 历史 PM 分段」与右侧时间轴查看'
                    )
                  ),
                  h(
                    'div',
                    {
                      className: 'pm-studio-pb-seg',
                      role: 'group',
                      'aria-label': 'PM 历史分段提示条'
                    },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: `pm-studio-pb-seg-btn${!historyBannerDismissed ? ' active' : ''}`,
                        'aria-pressed': !historyBannerDismissed ? 'true' : 'false',
                        'data-pm-segment-pref': 'show',
                        onClick: () => {
                          const saved = setPmHistorySegmentBannerDismissed(false);
                          setHistoryBannerDismissed(Boolean(saved.pmHistorySegmentBannerDismissed));
                          flashNotice('已保存');
                        }
                      },
                      '显示'
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: `pm-studio-pb-seg-btn${historyBannerDismissed ? ' active' : ''}`,
                        'aria-pressed': historyBannerDismissed ? 'true' : 'false',
                        'data-pm-segment-pref': 'hide',
                        onClick: () => {
                          const saved = setPmHistorySegmentBannerDismissed(true);
                          setHistoryBannerDismissed(Boolean(saved.pmHistorySegmentBannerDismissed));
                          flashNotice('已保存');
                        }
                      },
                      '隐藏'
                    )
                  )
                )
              )
            ),
            // 5. 上班作息（独立排班板块，专职服务 PM 收工换段与休息日手开建议停表）
            h(
              'section',
              { className: 'pm-settings-section', 'data-pref-group': 'schedule' },
              h(
                'div',
                { className: 'pm-settings-sec-hd' },
                h('span', { className: 'pm-settings-sec-title' }, '上班作息'),
                h('span', { className: 'pm-settings-sec-sub' }, '设置工作日与上下班时间，用于 PM 收工换段与休息日手开建议停表')
              ),
              h(
                'div',
                { className: 'pm-settings-card' },
                h(
                  'div',
                  { className: 'pm-studio-pref-row pm-settings-row', 'data-pref-key': 'workSchedulePreset' },
                  h(
                    'div',
                    { className: 'pm-studio-pref-label-col' },
                    h('span', { className: 'pm-studio-pref-name' }, '快捷班次'),
                    h('span', { className: 'pm-studio-pref-desc' }, '一键套用常见排班，用于 PM 收工换段与休息日手开建议停表')
                  ),
                  h(
                    'div',
                    { className: 'pm-studio-pb-seg' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: `pm-studio-pb-seg-btn${isStandard5d ? ' active' : ''}`,
                        onClick: () =>
                          applyPatch({ workDays: [1, 2, 3, 4, 5], workStartHour: 9, workEndHour: 18 })
                      },
                      '双休 9-18'
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: `pm-studio-pb-seg-btn${is996 ? ' active' : ''}`,
                        onClick: () =>
                          applyPatch({ workDays: [1, 2, 3, 4, 5, 6], workStartHour: 9, workEndHour: 21 })
                      },
                      '996 周日休'
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: `pm-studio-pb-seg-btn${isAllWeek ? ' active' : ''}`,
                        onClick: () =>
                          applyPatch({
                            workDays: [1, 2, 3, 4, 5, 6, 7],
                            workStartHour: effectiveStartHour,
                            workEndHour: effectiveEndHour
                          })
                      },
                      '全周'
                    )
                  )
                ),
                h(
                  'div',
                  { className: 'pm-studio-pref-row pm-settings-row', 'data-pref-key': 'workDays' },
                  h(
                    'div',
                    { className: 'pm-studio-pref-label-col' },
                    h('span', { className: 'pm-studio-pref-name' }, '工作日'),
                    h('span', { className: 'pm-studio-pref-desc' }, '未选中的休息日暂停手开旧会话建议提示，不影响已完结 PM 工位自动归档')
                  ),
                  h(
                    'div',
                    { className: 'pm-studio-workdays', role: 'group', 'aria-label': '工作日' },
                    ...WEEKDAY_ITEMS.map((item) => {
                      const active = effectiveWorkDays.includes(item.day);
                      return h(
                        'button',
                        {
                          key: item.day,
                          type: 'button',
                          title: item.full,
                          'aria-pressed': active,
                          className: `pm-studio-workday-pill${active ? ' active' : ''}`,
                          onClick: () => {
                            const next = active
                              ? effectiveWorkDays.filter((d) => d !== item.day)
                              : [...effectiveWorkDays, item.day].sort((a, b) => a - b);
                            if (next.length === 0) return;
                            applyPatch({ workDays: next });
                          }
                        },
                        item.short
                      );
                    })
                  )
                ),
                h(
                  'div',
                  { className: 'pm-studio-pref-row pm-settings-row', 'data-pref-key': 'workHours' },
                  h(
                    'div',
                    { className: 'pm-studio-pref-label-col' },
                    h('span', { className: 'pm-studio-pref-name' }, '开工 / 收工时间'),
                    h('span', { className: 'pm-studio-pref-desc' }, '收工后 PM 在后台安静换新段，次日开工零等待')
                  ),
                  h(
                    'div',
                    { className: 'pm-studio-workhours' },
                    h(
                      'select',
                      {
                        className: 'pm-studio-select',
                        'aria-label': '开工时间',
                        value: String(effectiveStartHour),
                        onChange: (ev: { target: { value: string } }) => {
                          const nextStart = Number(ev.target.value);
                          const nextEnd = effectiveEndHour > nextStart ? effectiveEndHour : Math.min(24, nextStart + 1);
                          applyPatch({ workStartHour: nextStart, workEndHour: nextEnd });
                        }
                      },
                      ...Array.from({ length: 24 }, (_, hr) =>
                        h('option', { key: hr, value: String(hr) }, formatHourLabel(hr))
                      )
                    ),
                    h('span', { className: 'pm-studio-workhours-sep' }, '～'),
                    h(
                      'select',
                      {
                        className: 'pm-studio-select',
                        'aria-label': '收工时间',
                        value: String(effectiveEndHour),
                        onChange: (ev: { target: { value: string } }) => {
                          const nextEnd = Number(ev.target.value);
                          const nextStart = nextEnd > effectiveStartHour ? effectiveStartHour : Math.max(0, nextEnd - 1);
                          applyPatch({ workStartHour: nextStart, workEndHour: nextEnd });
                        }
                      },
                      ...Array.from({ length: 24 }, (_, i) => i + 1).map((hr) =>
                        h('option', { key: hr, value: String(hr) }, formatHourLabel(hr))
                      )
                    )
                  )
                ),
                h(
                  'div',
                  { className: 'pm-studio-pref-schedule-note' },
                  summarizeWorkSchedule(effectiveWorkDays, effectiveStartHour, effectiveEndHour)
                )
              )
            )
          )
    );
  };
}
