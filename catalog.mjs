// 各 AI 客户端可选模型清单。只读本机信息，不发起模型请求。
import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';

export const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;

// Claude Code 2.1.x：--model 接受别名（指向最新版本）或完整模型名；--effort low|medium|high|xhigh|max。
export const CLAUDE_MODELS = [
  ['fable', 'Fable（别名，最新 Fable 5.2）'],
  ['opus', 'Opus（别名，最新 Opus 5.5）'],
  ['sonnet', 'Sonnet（别名，最新 Sonnet 5.5）'],
  ['haiku', 'Haiku（别名，最新 Haiku 5.5）'],
  ['claude-fable-5-2', 'Claude Fable 5.2'],
  ['claude-opus-5-5', 'Claude Opus 5.5'],
  ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
  ['claude-haiku-5-5', 'Claude Haiku 5.5'],
];

// agy 1.5.20 `agy models` 在本机的输出（2026-11-30）。点「刷新模型列表」会重新读取。
export const AGY_MODELS = [
  ['gemini-4-neon-high', 'Gemini 4 Neon (High)'], ['gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)'],
  ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'], ['gemini-4-neon-low', 'Gemini 4 Neon (Low)'],
  ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'], ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)'],
  ['gemini-4-carbon-low', 'Gemini 4 Carbon (Low)'], ['gemini-4-argon-medium', 'Gemini 4 Argon (Medium)'],
  ['gemini-4-argon-high', 'Gemini 4 Argon (High)'], ['gemini-4-argon-low', 'Gemini 4 Argon (Low)'],
  ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'], ['gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)'],
  ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'], ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)'],
  ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'], ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'],
  ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'], ['gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)'],
  ['gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)'], ['gemini-3.8-flash-low', 'Gemini 3.8 Flash (Low)'],
  ['claude-opus-5-5-low', 'Claude Opus 5.5 (Low)'], ['claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)'],
  ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)'], ['claude-sonnet-5-5-low', 'Claude Sonnet 5.5 (Low)'],
  ['claude-sonnet-5-5-medium', 'Claude Sonnet 5.5 (Medium)'], ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'],
  ['gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)'],
];

const choice = /^[A-Za-z0-9][A-Za-z0-9._:/@+\[\]-]{0,119}$/;

export function sortEfforts(values) {
  return [...new Set(values)].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
}

// agy 的模型名本身带强度档位（如 gemini-4-neon-high）时，不再单独传 --effort。
export function agyEntry(id, label) {
  return { id, label, ...(EFFORT_SUFFIX.test(id) ? { efforts: [] } : {}) };
}

export function parseAgyModels(text) {
  const models = [];
  for (const line of String(text).split(/\r?\n/)) {
    const match = line.match(/^\s*(\S+)\t+(.+?)\s*$/);
    if (match && choice.test(match[1])) models.push(agyEntry(match[1], match[2]));
  }
  return models;
}

const codexMemo = new Map();

// Codex 客户端把账户可用的模型缓存在 ~/.codex/models_cache.json；只取界面里可见（visibility 不是 hide）的模型。
export function codexCatalog(path) {
  let info;
  try { info = statSync(path); } catch { return null; }
  const memo = codexMemo.get(path);
  if (memo && memo.mtime === info.mtimeMs) return memo.value;
  let value = null;
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    const list = Array.isArray(data) ? data : (data.models ?? data.data ?? Object.values(data).find(Array.isArray) ?? []);
    const models = list.filter(item => item && typeof item === 'object' && item.visibility !== 'hide' && item.hidden !== true)
      .map(item => {
        const id = item.slug ?? item.id ?? item.model;
        const raw = item.supported_reasoning_levels ?? item.supported_reasoning_efforts ?? [];
        const efforts = sortEfforts((Array.isArray(raw) ? raw : []).map(level => typeof level === 'string' ? level : level?.effort ?? level?.id)
          .filter(level => typeof level === 'string' && choice.test(level)));
        const defaultEffort = item.default_reasoning_level ?? item.default_reasoning_effort ?? null;
        return typeof id === 'string' && choice.test(id) ? {
          id, label: typeof item.display_name === 'string' && item.display_name ? item.display_name : id,
          ...(efforts.length ? { efforts } : {}), ...(typeof defaultEffort === 'string' ? { default_effort: defaultEffort } : {}),
        } : null;
      }).filter(Boolean);
    if (models.length) value = { models, updated_at: Math.round(info.mtimeMs) };
  } catch {
    value = null;
  }
  codexMemo.set(path, { mtime: info.mtimeMs, value });
  return value;
}

export function listAgyModels(command, timeout = 20_000) {
  return new Promise((resolve, reject) => {
    execFile(command, ['models'], { timeout, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const models = parseAgyModels(stdout);
      if (models.length) resolve(models);
      else reject(new Error('agy models 没有返回模型列表' + (error ? '：' + (String(stderr).trim().split('\n').at(-1) || error.message) : '。')));
    });
  });
}
