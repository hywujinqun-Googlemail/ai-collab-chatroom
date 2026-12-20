import { basename } from 'node:path';
import { AGY_MODELS, CLAUDE_MODELS } from './catalog.mjs';

const choices = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/;
export const effortLabels = { minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高', ultra: '极限' };

const PRESETS = {
  claude: {
    models: CLAUDE_MODELS, efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    modelArgs: ['--model', '{{model}}'], effortArgs: ['--effort', '{{effort}}'],
  },
  codex: {
    models: [], efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], manual: true,
    modelArgs: ['--model', '{{model}}'], effortArgs: ['-c', 'model_reasoning_effort="{{effort}}"'],
  },
  gemini: {
    models: [], efforts: [], modelArgs: ['--model', '{{model}}'], effortArgs: [],
  },
  // Antigravity CLI（agy 1.5+）：--model 与 --effort（low|medium|high|xhigh|max）
  agy: {
    models: AGY_MODELS, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], manual: true,
    modelArgs: ['--model', '{{model}}'], effortArgs: ['--effort', '{{effort}}'],
  },
};

export const CLI_DEFAULT = { model: null, effort: null };

export function optionAllowed(adapter, key, value) {
  if (value === null) return true;
  if (typeof value !== 'string' || !choices.test(value)) return false;
  const field = key === 'model' ? 'models' : 'efforts';
  return (key === 'model' && adapter?.modelInput) || Boolean(adapter?.[field]?.some(option => option.id === value));
}

export function responderOptions(settings, command, InputError) {
  const engine = settings.engine ?? (Object.hasOwn(PRESETS, basename(command ?? '')) ? basename(command) : 'custom');
  if (typeof engine !== 'string' || (engine !== 'custom' && !Object.hasOwn(PRESETS, engine))) {
    throw new InputError('唤醒器 engine 需为 claude、codex、gemini、agy 或 custom。');
  }
  if (settings.profileEnv !== undefined && typeof settings.profileEnv !== 'boolean') {
    throw new InputError('profileEnv 必须为布尔值。');
  }
  const preset = PRESETS[engine] ?? {};
  const adapter = { engine };
  for (const [kind, field, label] of [['model', 'models', '模型'], ['effort', 'efforts', '思考强度']]) {
    const key = kind + 'Args';
    const args = settings[key] ?? preset[key] ?? [];
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
      throw new InputError(label + '参数模板必须为字符串数组。');
    }
    const raw = settings[field] ?? preset[field] ?? [];
    const declared = Array.isArray(raw) ? raw.map(item => typeof item === 'string' ? { id: item } :
      Array.isArray(item) ? { id: item[0], label: item[1] } : item && typeof item === 'object' ? { id: item.id, label: item.label } : null) : null;
    if (!declared || declared.length > 80 || declared.some(item => !item || typeof item.id !== 'string' || !choices.test(item.id) ||
        (item.label !== undefined && (typeof item.label !== 'string' || item.label.length > 120))) ||
        new Set(declared.map(item => item.id)).size !== declared.length) {
      throw new InputError(label + '选项必须为不重复的有效标识。');
    }
    const supported = args.length > 0 || settings.profileEnv === true;
    if (!supported && settings[field]?.length) throw new InputError('请为' + label + '配置参数模板或 profileEnv。');
    adapter[key] = args;
    adapter[field] = supported ? declared.map(({ id, label: name }) => ({
      id, label: name ?? (kind === 'effort' && Object.hasOwn(effortLabels, id) ? effortLabels[id] : id),
    })) : [];
    if (kind === 'model') adapter.modelInput = supported && (declared.length === 0 || (settings.models === undefined && preset.manual === true));
    const defaultKey = kind === 'model' ? 'defaultModel' : 'defaultEffort';
    adapter[defaultKey] = settings[defaultKey] ?? null;
    if (!optionAllowed(adapter, kind, adapter[defaultKey])) throw new InputError(label + '默认值不在可用选项中。');
  }
  return adapter;
}

function removePresetOverrides(adapter, profile) {
  const { engine, args } = adapter;
  if (!engine || engine === 'custom') return args;
  const output = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') return output.concat(args.slice(index));
    if (profile.model !== null && (arg === '--model' || (arg === '-m' && engine !== 'claude'))) {
      index++;
    } else if (profile.model !== null && /^(--model|-m)=/.test(arg)) {
      continue;
    } else if (profile.effort !== null && ['claude', 'agy'].includes(engine) && arg === '--effort') {
      index++;
    } else if (profile.effort !== null && ['claude', 'agy'].includes(engine) && arg.startsWith('--effort=')) {
      continue;
    } else if (profile.effort !== null && engine === 'codex' && ['-c', '--config'].includes(arg) &&
        /^\s*model_reasoning_effort\s*=/.test(args[index + 1] ?? '')) {
      index++;
    } else if (profile.effort !== null && engine === 'codex' && /^(?:-c|--config)=\s*model_reasoning_effort\s*=/.test(arg)) {
      continue;
    } else {
      output.push(arg);
    }
  }
  return output;
}

export function responderArguments(adapter, profile, render) {
  const base = removePresetOverrides(adapter, profile);
  const model = profile.model === null ? [] : adapter.modelArgs ?? [];
  const effort = profile.effort === null ? [] : adapter.effortArgs ?? [];
  const args = [];
  const execCommand = adapter.engine === 'codex' && ['exec', 'e'].includes(base[0]) ? base[0] : null;
  if (execCommand) args.push(execCommand);
  if (!base.includes('{{model_args}}')) args.push(...model);
  if (!base.includes('{{effort_args}}')) args.push(...effort);
  for (const arg of execCommand ? base.slice(1) : base) {
    if (arg === '{{model_args}}') args.push(...model);
    else if (arg === '{{effort_args}}') args.push(...effort);
    else args.push(arg);
  }
  return args.map(render);
}
