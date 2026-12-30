import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) throw new Error(`Provider Icon Test Failed: ${msg}`);
}

const FRAGMENT = Symbol.for('test.fragment');

// Minimal stateful React hook runtime: enough to open TaskModelPicker and switch its rail.
function createMockReact() {
  const states = [];
  let cursor = 0;
  const React = {
    Fragment: FRAGMENT,
    createElement(type, props, ...children) {
      const flat = [];
      const push = (item) => {
        if (item === null || item === undefined || item === false || item === true) return;
        if (Array.isArray(item)) {
          for (const sub of item) push(sub);
        } else {
          flat.push(item);
        }
      };
      push(children);
      return { type, props: props ?? {}, children: flat };
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in states)) {
        states[index] = typeof initial === 'function' ? initial() : initial;
      }
      return [
        states[index],
        (next) => {
          states[index] = typeof next === 'function' ? next(states[index]) : next;
        }
      ];
    },
    useEffect() {},
    useRef(initial) {
      return { current: initial };
    },
    useMemo(factory) {
      return factory();
    },
    useCallback(fn) {
      return fn;
    },
    beginRender() {
      cursor = 0;
    }
  };
  return React;
}

function collectText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (typeof node === 'object' && Array.isArray(node.children)) {
    return node.children.map(collectText).join('');
  }
  return '';
}

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) findAll(child, predicate, out);
  }
  return out;
}

function findFirst(node, predicate) {
  return findAll(node, predicate, [])[0] ?? null;
}

const SVG_PREFIX = 'data:image/svg+xml;base64,';

function decodeLogoSrc(src) {
  assert(typeof src === 'string' && src.startsWith(SVG_PREFIX), `Logo src must be a base64 SVG data URL, got: ${String(src).slice(0, 48)}`);
  return Buffer.from(src.slice(SVG_PREFIX.length), 'base64').toString('utf8');
}

function logosOf(mark) {
  return findAll(mark, (node) => node.type === 'img');
}

function assertMark(mark, { key, kind, size, label }) {
  const context = label ? `${label}: ` : '';
  assert(mark && mark.type === 'span', `${context}provider mark must be a span`);
  assert(
    mark.props['data-pm-provider-mark'] === key,
    `${context}expected data-pm-provider-mark="${key}", got "${mark.props['data-pm-provider-mark']}"`
  );
  assert(
    mark.props['data-pm-provider-mark-kind'] === kind,
    `${context}expected mark kind "${kind}", got "${mark.props['data-pm-provider-mark-kind']}"`
  );
  assert(mark.props['aria-hidden'] === 'true', `${context}provider mark must be aria-hidden`);
  assert(String(mark.props.className).includes('pm-studio-provider-mark'), `${context}provider mark must use the shared tile class`);
  assert(
    mark.props.style?.width === `${size}px` && mark.props.style?.height === `${size}px`,
    `${context}expected ${size}px tile, got ${JSON.stringify(mark.props.style)}`
  );
}

function assertBrand(mark, expected, { size = 24, label = '' } = {}) {
  assertMark(mark, { key: expected.key, kind: 'brand', size, label });
  assert(String(mark.props.className).includes('pm-studio-provider-mark--brand'), `${label}: expected brand modifier`);
  const images = logosOf(mark);
  assert(images.length === (expected.images ?? 1), `${label}: expected ${expected.images ?? 1} logo images, got ${images.length}`);
  const svg = decodeLogoSrc(images[0].props.src);
  assert(svg.startsWith('<svg') && svg.endsWith('</svg>'), `${label}: decoded logo must be a complete SVG`);
  assert(svg.includes('viewBox='), `${label}: decoded logo must define a viewBox`);
  for (const needle of expected.needles) {
    assert(svg.includes(needle), `${label}: expected SVG to contain ${JSON.stringify(needle)}`);
  }
  return svg;
}

function assertMonogram(mark, expected, { size = 18, label = '' } = {}) {
  assertMark(mark, { key: 'monogram', kind: 'monogram', size, label });
  assert(String(mark.props.className).includes('pm-studio-mp-monogram'), `${label}: monogram must keep the legacy fallback class`);
  assert(logosOf(mark).length === 0, `${label}: monogram must not render an image`);
  assert(collectText(mark) === expected.letter, `${label}: expected monogram "${expected.letter}", got "${collectText(mark)}"`);
  if (expected.fontSize !== undefined) {
    assert(
      mark.props.style.fontSize === `${expected.fontSize}px`,
      `${label}: expected fontSize ${expected.fontSize}px, got ${mark.props.style.fontSize}`
    );
  }
}

async function run() {
  const { renderProviderIcon } = await import(pathToFileURL(path.join(ROOT, 'dist', 'client', 'provider-icons.js')).href);
  const { PROVIDER_MARK_ASSETS } = await import(pathToFileURL(path.join(ROOT, 'dist', 'client', 'provider-icons.data.js')).href);
  const { createTaskModelPicker } = await import(
    pathToFileURL(path.join(ROOT, 'dist', 'client', 'components', 'TaskModelPicker.js')).href
  );
  const { STUDIO_CSS } = await import(pathToFileURL(path.join(ROOT, 'dist', 'client', 'styles.js')).href);

  const React = createMockReact();

  // =========================================================================
  // 1. Exact / alias / fuzzy provider matching against the official mark set
  // =========================================================================
  {
    const cases = [
      {
        id: 'deepseek-official',
        name: 'DeepSeek',
        key: 'deepseek',
        needles: ['M23.748 4.651', '#5786FE', '<title>DeepSeek</title>'],
        label: 'DeepSeek official id'
      },
      {
        id: 'acme-relay',
        name: 'DeepSeek',
        key: 'deepseek',
        needles: ['M23.748 4.651', '#5786FE'],
        label: 'DeepSeek by display name'
      },
      { id: 'deepseek-account', name: 'DeepSeek Account', key: 'deepseek', needles: ['M23.748 4.651'], label: 'DeepSeek account alias' },
      { id: 'antigravity', name: 'Antigravity', key: 'antigravity', needles: ['id="ag-r"', '#EA4335'], label: 'Antigravity id' },
      { id: 'google-ai-ultra', name: 'Google AI Ultra', key: 'antigravity', needles: ['id="ag-r"'], label: 'Antigravity alias wins over google' },
      { id: 'agy', name: 'Antigravity', key: 'antigravity', needles: ['id="ag-r"'], label: 'Antigravity fuzzy alias' },
      { id: 'kimi-coding', name: 'Kimi', key: 'kimi', needles: ['#1783FF', '#E8E8E8'], images: 2, label: 'Kimi coding alias' },
      { id: 'workbuddy', name: 'WorkBuddy', key: 'workbuddy', needles: ['#00D9A3', 'wb-bg'], label: 'WorkBuddy id' },
      { id: 'minimax-cn', name: 'MiniMax', key: 'minimax', needles: ['lobe-icons-minimax'], label: 'MiniMax cn alias' },
      { id: 'aliyun', name: 'aliyun', key: 'aliyun', needles: ['#FF6A00'], label: 'Aliyun id' },
      { id: 'qwen-token-plan-cn', name: 'Qwen', key: 'qwen', needles: ['M19.713 2.825'], label: 'Qwen token plan alias' },
      { id: 'google', name: 'Google', key: 'google', needles: ['#4285F4', '#EA4335'], label: 'Google id' },
      { id: 'gemini-cli', name: 'Gemini CLI', key: 'google', needles: ['#4285F4'], label: 'Gemini fuzzy alias' },
      { id: 'google-vertex', name: 'Google Vertex', key: 'vertexai', needles: ['<title>VertexAI</title>'], label: 'Vertex exact alias' },
      { id: 'openai-codex', name: 'OpenAI Codex', key: 'openai', needles: ['#10A37F'], label: 'OpenAI codex alias' },
      { id: 'corporate-gpt', name: 'Corporate GPT', key: 'openai', needles: ['#10A37F'], label: 'GPT fuzzy alias' },
      { id: 'anthropic', name: 'Anthropic', key: 'anthropic', needles: ['#191919'], label: 'Anthropic id' },
      { id: 'my-claude-proxy', name: 'Claude Proxy', key: 'anthropic', needles: ['#191919'], label: 'Claude fuzzy alias' },
      { id: 'moonshotai-cn', name: 'Moonshot AI', key: 'moonshot', needles: ['<title>Moonshot AI</title>', '#000000'], label: 'Moonshot cn alias' },
      { id: 'ant-ling', name: 'Ant Ling', key: 'ling', needles: ['<title>Ling</title>'], label: 'Ling exact alias' },
      { id: 'amazon-bedrock', name: 'AWS Bedrock', key: 'bedrock', needles: ['<title>Bedrock</title>'], label: 'Bedrock exact alias' },
      { id: 'xiaomi-token-plan-ams', name: 'Xiaomi MiMo', key: 'xiaomi', needles: ['<title>XiaomiMiMo</title>'], label: 'Xiaomi token plan alias' },
      { id: 'zai-coding-cn', name: 'Z.ai Coding', key: 'zai', needles: ['#E8E8E8'], label: 'Z.ai coding alias' }
    ];
    for (const item of cases) {
      const mark = renderProviderIcon(React, item.id, item.name, 24);
      assertBrand(mark, item, { size: 24, label: item.label });
      assert(!String(mark.props.className).includes('--ink'), `${item.label}: color/dual logo must not carry ink filter class`);
    }
    console.log('[PASS] 1. Exact, alias and fuzzy provider mappings render the expected official marks');
  }

  // =========================================================================
  // 2. Every vendored asset is reachable and self-contained
  // =========================================================================
  {
    const keys = Object.keys(PROVIDER_MARK_ASSETS);
    assert(keys.length === 56, `Expected 56 vendored provider marks, got ${keys.length}`);
    const seen = new Set();
    for (const key of keys) {
      const asset = PROVIDER_MARK_ASSETS[key];
      assert(typeof asset.title === 'string' && asset.title.length > 0, `${key}: missing title`);
      const mark = renderProviderIcon(React, key, asset.title, 24);
      assertBrand(mark, { key, needles: ['<svg'], images: asset.lightSvg === undefined ? 1 : 2 }, { size: 24, label: `asset ${key}` });
      const svg = decodeLogoSrc(logosOf(mark)[0].props.src);
      assert(!seen.has(svg), `${key}: duplicate vector found in registry`);
      seen.add(svg);
      assert(!/<script|onload=|onerror=/i.test(svg), `${key}: logo must not contain scripts or event handlers`);
      assert(!/\shref\s*=|url\(\s*['"]?https?:/i.test(svg), `${key}: logo must not reference external resources`);
      assert(!svg.includes('M4.5 13.5'), `${key}: legacy hand-drawn provider emblem must not be vendored`);
    }
    console.log('[PASS] 2. All 56 vendored marks are reachable, unique and self-contained');
  }

  // =========================================================================
  // 3. Theme tone classes and dual light/dark artwork
  // =========================================================================
  {
    const darkInk = renderProviderIcon(React, 'moonshotai-cn', 'Moonshot AI', 24);
    assert(String(darkInk.props.className).includes('pm-studio-provider-mark--dark-ink'), 'Moonshot must use dark-ink treatment');

    const lightInk = renderProviderIcon(React, 'zai', 'Z.ai', 24);
    assert(String(lightInk.props.className).includes('pm-studio-provider-mark--light-ink'), 'Z.ai must use light-ink treatment');

    const color = renderProviderIcon(React, 'openai', 'OpenAI', 24);
    assert(!String(color.props.className).includes('--dark-ink'), 'OpenAI must not be inverted as dark ink');
    assert(!String(color.props.className).includes('--light-ink'), 'OpenAI must not be inverted as light ink');

    for (const key of ['kimi', 'cerebras', 'openrouter']) {
      const mark = renderProviderIcon(React, key, key, 24);
      const images = logosOf(mark);
      assert(images.length === 2, `${key}: expected dark + light logo variants, got ${images.length}`);
      const [darkImg, lightImg] = images;
      assert(String(darkImg.props.className).includes('pm-studio-provider-mark-logo--dark'), `${key}: first image must be the dark-theme variant`);
      assert(String(lightImg.props.className).includes('pm-studio-provider-mark-logo--light'), `${key}: second image must be the light-theme variant`);
      assert(darkImg.props.src !== lightImg.props.src, `${key}: light-theme variant must be recolored`);
      const darkSvg = decodeLogoSrc(darkImg.props.src);
      const lightSvg = decodeLogoSrc(lightImg.props.src);
      if (key === 'openrouter') {
        assert(darkSvg.includes('#C8FF00') && lightSvg.includes('#5046E5'), 'OpenRouter light variant recolor mismatch');
      } else {
        assert(darkSvg.includes('#E8E8E8') && lightSvg.includes('#1D2129'), `${key}: light variant recolor mismatch`);
      }
    }
    console.log('[PASS] 3. Dark/light theme variants and ink filters are wired');
  }

  // =========================================================================
  // 4. Unknown / stale provider monogram fallback
  // =========================================================================
  {
    const cases = [
      { id: 'retired-vendor', name: 'Retired Vendor', size: 18, letter: 'R', fontSize: 9 },
      { id: 'mystery', name: '', size: 24, letter: 'M', fontSize: 11 },
      { id: 'unknown', name: '星河智算', size: 18, letter: '星', fontSize: 9 },
      { id: '', name: '', size: 16, letter: 'M', fontSize: 9 }
    ];
    for (const item of cases) {
      const mark = renderProviderIcon(React, item.id, item.name, item.size);
      assertMonogram(mark, { letter: item.letter, fontSize: item.fontSize }, { size: item.size, label: `fallback ${item.id || '(empty)'}` });
    }
    console.log('[PASS] 4. Unknown / stale providers keep a deterministic, size-aware monogram');
  }

  // =========================================================================
  // 5. TaskModelPicker integration: trigger, rail and group heading share marks
  // =========================================================================
  {
    const models = [
      { provider: 'deepseek-official', providerName: 'DeepSeek', model: 'deepseek-flash', modelName: 'DeepSeek Flash', reasoningEfforts: [{ id: 'high', label: '高' }], defaultReasoningEffort: 'high' },
      { provider: 'antigravity', providerName: 'Antigravity', model: 'gemini-4-neon', modelName: 'Gemini Neon', reasoningEfforts: [] },
      { provider: 'kimi-coding', providerName: 'Kimi', model: 'k3.1-pro', modelName: 'K3.1 Pro', reasoningEfforts: [] },
      { provider: 'minimax-cn', providerName: 'MiniMax', model: 'MiniMax-M4', modelName: 'MiniMax-M4', reasoningEfforts: [] },
      { provider: 'workbuddy', providerName: 'WorkBuddy', model: 'workbuddy-1', modelName: 'WorkBuddy 1', reasoningEfforts: [] },
      { provider: 'retired-vendor', providerName: 'Retired Vendor', model: 'retired-x1', modelName: 'Retired X1', reasoningEfforts: [] }
    ];
    const Picker = createTaskModelPicker(React);
    const props = {
      pmId: 'pm-provider-icons',
      value: { mode: 'custom', provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
      availableModels: models,
      onChange: () => {}
    };
    const renderTree = () => {
      React.beginRender();
      return Picker(props);
    };

    let tree = renderTree();
    const trigger = findFirst(tree, (node) => node.props?.['data-pm-task-model-trigger'] === 'true');
    assert(trigger, 'TaskModelPicker must render the custom model trigger');
    const triggerSlot = findFirst(tree, (node) => node.props?.className === 'pm-studio-model-trigger-icon');
    assert(triggerSlot, 'Trigger icon slot must exist');
    const triggerMarks = findAll(triggerSlot, (node) => node.props?.['data-pm-provider-mark'] !== undefined);
    assert(triggerMarks.length === 1, `Trigger slot must contain exactly one unified mark, got ${triggerMarks.length}`);
    assertBrand(triggerMarks[0], { key: 'deepseek', needles: ['M23.748 4.651', '#5786FE'] }, { size: 18, label: 'trigger' });
    assert(collectText(trigger).includes('DeepSeek Flash') && collectText(trigger).includes('DeepSeek'), 'Trigger must keep model and provider text');

    // Open the picker and assert every provider tab renders through the registry.
    trigger.props.onClick();
    tree = renderTree();
    const picker = findFirst(tree, (node) => node.props?.['data-pm-task-model-picker'] === 'true');
    assert(picker, 'Clicking the trigger must open the picker');
    const tabs = findAll(picker, (node) => node.props?.['data-pm-provider-tab'] !== undefined);
    assert(tabs.length === models.length, `Expected ${models.length} provider tabs, got ${tabs.length}`);
    const expectedTabs = {
      'deepseek-official': { key: 'deepseek', needles: ['M23.748 4.651', '#5786FE'] },
      antigravity: { key: 'antigravity', needles: ['id="ag-r"'] },
      'kimi-coding': { key: 'kimi', needles: ['#1783FF'], images: 2 },
      'minimax-cn': { key: 'minimax', needles: ['lobe-icons-minimax'] },
      workbuddy: { key: 'workbuddy', needles: ['#00D9A3'] }
    };
    for (const tab of tabs) {
      const providerId = tab.props['data-pm-provider-tab'];
      const marks = findAll(tab, (node) => node.props?.['data-pm-provider-mark'] !== undefined);
      assert(marks.length === 1, `${providerId}: rail tab must contain exactly one unified mark, got ${marks.length}`);
      if (providerId === 'retired-vendor') {
        assertMonogram(marks[0], { letter: 'R', fontSize: 11 }, { size: 24, label: 'rail monogram' });
      } else {
        assertBrand(marks[0], expectedTabs[providerId], { size: 24, label: `rail ${providerId}` });
      }
    }

    // Group heading reuses the 16px mark; initially the selected DeepSeek group is shown.
    const groupHeads = () => findAll(tree, (node) => String(node.props?.className ?? '').includes('pm-studio-mp-group-head'));
    let heads = groupHeads();
    assert(heads.length === 1, `Expected one visible group heading before switching providers, got ${heads.length}`);
    const initialHeadMark = findFirst(heads[0], (node) => node.props?.['data-pm-provider-mark'] !== undefined);
    assertBrand(initialHeadMark, { key: 'deepseek', needles: ['M23.748 4.651'] }, { size: 16, label: 'group heading' });
    assert(collectText(heads[0]).includes('DeepSeek'), 'Group heading must keep the provider name');

    // Switch provider in the rail: group heading follows the active provider mark.
    const kimiTab = tabs.find((tab) => tab.props['data-pm-provider-tab'] === 'kimi-coding');
    kimiTab.props.onClick();
    tree = renderTree();
    heads = groupHeads();
    assert(heads.length === 1, 'Expected one group heading after switching to Kimi');
    const kimiHeadMark = findFirst(heads[0], (node) => node.props?.['data-pm-provider-mark'] !== undefined);
    assertBrand(kimiHeadMark, { key: 'kimi', needles: ['#1783FF'], images: 2 }, { size: 16, label: 'Kimi group heading' });
    assert(collectText(heads[0]).includes('Kimi'), 'Group heading must follow the selected provider');

    // Unknown provider keeps the monogram fallback in the heading too.
    const staleTab = tabs.find((tab) => tab.props['data-pm-provider-tab'] === 'retired-vendor');
    staleTab.props.onClick();
    tree = renderTree();
    heads = groupHeads();
    const staleHeadMark = findFirst(heads[0], (node) => node.props?.['data-pm-provider-mark'] !== undefined);
    assertMonogram(staleHeadMark, { letter: 'R', fontSize: 9 }, { size: 16, label: 'unknown group heading' });
    assert(collectText(heads[0]).includes('Retired Vendor'), 'Unknown provider heading must keep its display name');
    console.log('[PASS] 5. TaskModelPicker trigger, provider rail and group heading share the registry marks');
  }

  // =========================================================================
  // 6. Regression guards: private hand-drawn emblems removed and CSS wired
  // =========================================================================
  {
    const pickerJs = fs.readFileSync(path.join(ROOT, 'dist', 'client', 'components', 'TaskModelPicker.js'), 'utf8');
    for (const legacyPath of ['M4.5 13.5', 'M12 4.2L5.2 19.2', 'M5 12v2M8 8.5v7', 'M7 5.5v13', 'M8.5 8H6']) {
      assert(!pickerJs.includes(legacyPath), `TaskModelPicker must not keep the private hand-drawn SVG path ${legacyPath}`);
    }
    assert(pickerJs.includes('provider-icons'), 'TaskModelPicker must import the shared provider icon registry');
    assert(pickerJs.includes('renderProviderIcon'), 'TaskModelPicker must call renderProviderIcon');

    const bundle = fs.readFileSync(path.join(ROOT, 'dist', 'client', 'client.js'), 'utf8');
    assert(bundle.includes('provider-icons.js'), 'Client bundle must include the provider icon registry module');
    assert(bundle.includes('data-pm-provider-mark'), 'Client bundle must emit the provider mark test hooks');
    assert(!bundle.includes('M4.5 13.5'), 'Client bundle must not contain the legacy DeepSeek fish path');

    for (const selector of [
      '.pm-studio-provider-mark',
      '.pm-studio-provider-mark img',
      '.pm-studio-provider-mark .pm-studio-provider-mark-logo--dark',
      '.pm-studio-provider-mark .pm-studio-provider-mark-logo--light',
      'body[data-ds-dark-theme] .pm-studio-provider-mark .pm-studio-provider-mark-logo--dark',
      'body[data-ds-dark-theme] .pm-studio-provider-mark .pm-studio-provider-mark-logo--light',
      'body[data-ds-dark-theme] .pm-studio-provider-mark--dark-ink img',
      'body:not([data-ds-dark-theme]) .pm-studio-provider-mark--light-ink img',
      '.pm-studio-mp-group-title'
    ]) {
      assert(STUDIO_CSS.includes(selector), `STUDIO_CSS must define ${selector}`);
    }
    console.log('[PASS] 6. Legacy hand-drawn emblems are gone and the shared tile styles are bundled');
  }

  console.log('[OK] All provider icon registry, fallback, theme and picker integration tests passed!');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
