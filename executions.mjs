import { randomUUID } from 'node:crypto';
import { checkChannelAccess, InputError, isRecord, memberId, requireChannel } from './config.mjs';
import { CLI_DEFAULT, effortLabels, optionAllowed } from './responder-options.mjs';
import { agyEntry, codexCatalog, listAgyModels, sortEfforts } from './catalog.mjs';
import { extractTaskId } from './web/format.mjs';
import { cleanText, EVENT_KINDS, eventMode, KEEP_MS, KEEP_RUNS, resumeCommand } from './events.mjs';

const ACTIVE = "('queued', 'starting', 'running')";

export function installExecutions(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS execution_runs (
      id TEXT PRIMARY KEY,
      member TEXT NOT NULL,
      channel TEXT NOT NULL,
      message_id INTEGER NOT NULL REFERENCES messages(id),
      source TEXT NOT NULL CHECK (source IN ('auto', 'proxy', 'manual')),
      status TEXT NOT NULL CHECK (status IN ('queued', 'starting', 'running', 'completed', 'failed', 'timed_out', 'cancelled', 'superseded')),
      model TEXT, effort TEXT, stage TEXT, percent INTEGER, detail TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      started_at INTEGER, finished_at INTEGER, last_output_at INTEGER,
      result_id INTEGER REFERENCES messages(id)
    );
    CREATE INDEX IF NOT EXISTS execution_origin ON execution_runs(member, channel, message_id, created_at);
    CREATE INDEX IF NOT EXISTS execution_recent ON execution_runs(created_at);
  `);
  // v2.3 增量列：接力来源与链深度、官方客户端会话 ID。只加可空列，旧版仍能读取。
  const columns = new Set(db.prepare('PRAGMA table_info(execution_runs)').all().map(column => column.name));
  for (const [name, type] of [['relay_from', 'TEXT'], ['relay_depth', 'INTEGER'], ['session_id', 'TEXT'], ['engine', 'TEXT'], ['events_mode', 'TEXT']]) {
    if (!columns.has(name)) db.exec('ALTER TABLE execution_runs ADD COLUMN ' + name + ' ' + type);
  }
  // v2.4 执行详情：每次执行的进度历史与关键输出（已脱敏的简短摘要）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS execution_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS execution_events_run ON execution_events(run_id, id);
  `);
}

const STATUS_TEXT = {
  queued: '排队等待', starting: '正在启动', running: '进程已启动', completed: '进程已结束', failed: '执行失败',
  timed_out: '执行超时', cancelled: '已取消', superseded: '已合并到新任务',
};

function reportText(value, max, label) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new InputError(label + '请使用 1 到 ' + max + ' 个字符。');
  }
  return value.trim();
}

export function createExecutionStore(db, config, transaction, now) {
  const setting = db.prepare('SELECT value FROM settings WHERE key = ?');
  const saveSetting = db.prepare(`
    INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const byId = db.prepare('SELECT * FROM execution_runs WHERE id = ?');
  const message = db.prepare('SELECT id, channel FROM messages WHERE id = ? AND deleted_at IS NULL');
  const insert = db.prepare(`
    INSERT INTO execution_runs(id, member, channel, message_id, source, status, model, effort, created_at, updated_at, started_at,
      relay_from, relay_depth)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const state = db.prepare(`
    UPDATE execution_runs SET status = ?, detail = coalesce(?, detail), updated_at = ?,
      started_at = CASE WHEN ? = 'running' THEN coalesce(started_at, ?) ELSE started_at END,
      finished_at = CASE WHEN ? IN ${ACTIVE} THEN NULL ELSE ? END
    WHERE id = ? AND status IN ${ACTIVE}
  `);
  const output = db.prepare(`
    UPDATE execution_runs SET last_output_at = ?, updated_at = ?
    WHERE id = ? AND status IN ${ACTIVE}
  `);
  const milestone = db.prepare(`
    UPDATE execution_runs SET stage = coalesce(?, stage), detail = coalesce(?, detail),
      percent = CASE WHEN ? IS NULL THEN percent ELSE max(coalesce(percent, 0), ?) END, updated_at = ?
    WHERE id = ? AND status IN ${ACTIVE}
  `);
  const addEvent = db.prepare('INSERT INTO execution_events(run_id, at, kind, text) VALUES (?, ?, ?, ?)');
  const runOfReply = db.prepare(`
    SELECT id FROM execution_runs WHERE member = ? AND channel = ? AND message_id = ?
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `);
  const link = db.prepare(`
    UPDATE execution_runs SET result_id = ?, updated_at = ?
    WHERE id = (SELECT id FROM execution_runs WHERE member = ? AND channel = ? AND message_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT 1)
  `);

  const lastStatus = new Map();
  function event(runId, kind, text) {
    if (!EVENT_KINDS.includes(kind)) return;
    const value = cleanText(text, config.redactNames);
    if (!value) return;
    if (kind === 'status') {
      if (lastStatus.get(runId) === value) return; // 相同状态只记一次
      lastStatus.set(runId, value);
      if (lastStatus.size > 500) lastStatus.delete(lastStatus.keys().next().value);
    }
    addEvent.run(runId, now(), kind, value);
  }

  function visible(viewer, channel) {
    return viewer === 'owner' || !channel.startsWith('dm:') || channel === 'dm:' + viewer;
  }

  function agent(value) {
    const id = memberId(config, value);
    if (!config.members.some(member => member.id === id && member.role === 'ai')) {
      throw new InputError('请选择 AI 席位。');
    }
    return id;
  }

  function preference(member) {
    const adapter = config.responders[member];
    if (!adapter) return CLI_DEFAULT;
    const raw = setting.get('execution.profile.' + member)?.value;
    const saved = raw ? JSON.parse(raw) : {};
    const values = {};
    for (const [key, fallback] of [['model', adapter.defaultModel], ['effort', adapter.defaultEffort]]) {
      values[key] = optionAllowed(adapter, key, saved[key]) ? saved[key] : fallback ?? null;
    }
    return values;
  }

  // 模型清单：Codex 读客户端缓存 ~/.codex/models_cache.json；反重力用最近一次 `agy models` 的结果（未刷新时用内置的本机列表）；
  // Claude 用 Claude Code 支持的别名与完整模型名。都只读本机，不发起模型请求。
  function catalogFor(member, adapter) {
    if (!adapter) return { models: [], source: null, updated_at: null };
    if (adapter.engine === 'codex' && config.codexModelsCache) {
      const found = codexCatalog(config.codexModelsCache);
      if (found) return { models: found.models, source: '本机 Codex 客户端模型列表（~/.codex/models_cache.json）', updated_at: found.updated_at };
    }
    if (adapter.engine === 'agy') {
      const raw = setting.get('catalog.' + member)?.value;
      if (raw) {
        try {
          const saved = JSON.parse(raw);
          return { models: saved.models.map(item => agyEntry(item.id, item.label)), source: '本机 agy models', updated_at: saved.at };
        } catch {}
      }
      return { models: (adapter.models ?? []).map(item => agyEntry(item.id, item.label)), source: '本机 agy models（2026-11-30 读取，可刷新）', updated_at: null };
    }
    const models = adapter.models ?? [];
    return { models, source: models.length ? '本机 ' + (adapter.engine === 'claude' ? 'Claude Code' : adapter.engine) + ' 支持的模型' : null, updated_at: null };
  }

  function profiles() {
    return config.members.filter(member => member.role === 'ai').map(member => {
      const adapter = config.responders[member.id];
      const catalog = catalogFor(member.id, adapter);
      const efforts = sortEfforts([...(adapter?.efforts ?? []).map(item => item.id),
        ...catalog.models.flatMap(model => model.efforts ?? [])]).filter(id => adapter?.efforts?.some(item => item.id === id));
      return {
        member: member.id, enabled: adapter?.enabled === true, engine: adapter?.engine ?? null,
        models: catalog.models, efforts: efforts.map(id => ({ id, label: effortLabels[id] ?? id })),
        model_input: adapter?.modelInput === true, catalog_source: catalog.source, catalog_updated_at: catalog.updated_at,
        refreshable: adapter?.engine === 'agy' || adapter?.engine === 'codex',
        ...preference(member.id),
      };
    });
  }

  async function refreshCatalog(input) {
    const member = agent(input?.member);
    const adapter = config.responders[member];
    if (adapter?.engine === 'agy') {
      const models = await listAgyModels(adapter.command);
      saveSetting.run('catalog.' + member, JSON.stringify({ models: models.map(({ id, label }) => ({ id, label })), at: now() }));
    } else if (adapter?.engine !== 'codex') {
      throw new InputError('这个席位的模型列表来自本机配置，无需刷新。');
    }
    return profiles().find(profile => profile.member === member);
  }

  function setProfile(input) {
    const member = agent(input.member);
    if (!Object.hasOwn(input, 'model') && !Object.hasOwn(input, 'effort')) {
      throw new InputError('请指定模型或思考强度。');
    }
    return transaction(() => {
      const selected = { ...preference(member) };
      const adapter = config.responders[member];
      for (const [key, label] of [['model', '模型'], ['effort', '思考强度']]) {
        if (!Object.hasOwn(input, key)) continue;
        if (!optionAllowed(adapter, key, input[key])) throw new InputError('该席位不支持所选' + label + '。');
        selected[key] = input[key];
      }
      const model = selected.model === null ? null : catalogFor(member, adapter).models.find(item => item.id === selected.model);
      if (model?.efforts && selected.effort !== null && !model.efforts.includes(selected.effort)) {
        throw new InputError(model.efforts.length ? model.label + ' 支持的思考强度：' + model.efforts.map(id => effortLabels[id] ?? id).join('、') + '。' :
          model.label + ' 的模型名已包含思考强度档位，请把思考强度设为「沿用本机 CLI 设置」。');
      }
      saveSetting.run('execution.profile.' + member, JSON.stringify(selected));
      return { member, ...selected };
    });
  }

  function create({ id = randomUUID(), member, message_id, channel, source, status, profile = CLI_DEFAULT, relay = null }) {
    const at = now();
    insert.run(id, member, channel, message_id, source, status, profile.model, profile.effort,
      at, at, status === 'running' ? at : null, relay?.from ?? null, relay?.depth ?? null);
    const engine = source === 'manual' ? null : config.responders[member]?.engine ?? null;
    db.prepare('UPDATE execution_runs SET engine = ?, events_mode = ? WHERE id = ?')
      .run(engine, source === 'manual' ? 'report' : eventMode(engine), id);
    event(id, 'status', STATUS_TEXT[status] ?? status);
    return id;
  }

  function transition(id, status, detail = null) {
    const at = now();
    const safeDetail = typeof detail === 'string' && detail.trim() ? cleanText(detail, config.redactNames) : detail;
    const changed = state.run(status, safeDetail, at, status, at, status, at, id).changes > 0;
    if (changed) event(id, 'status', (STATUS_TEXT[status] ?? status) + (safeDetail ? '：' + safeDetail : ''));
    return changed;
  }

  function report(input, expectedRun) {
    if (!isRecord(input)) throw new InputError('进度参数必须是对象。');
    const member = agent(input.member);
    const rawStage = reportText(input.stage, 80, '阶段');
    const rawDetail = reportText(input.detail, 500, '说明');
    const stage = rawStage ? cleanText(rawStage, config.redactNames) : rawStage;
    const detail = rawDetail ? cleanText(rawDetail, config.redactNames) : rawDetail;
    const percent = input.percent ?? null;
    if (percent !== null && (!Number.isInteger(percent) || percent < 0 || percent > 100)) {
      throw new InputError('percent 必须是 0 到 100 的整数。');
    }
    const status = input.status ?? 'running';
    if (!['running', 'completed', 'failed'].includes(status)) throw new InputError('无效的执行状态。');
    return transaction(() => {
      let id = input.run_id ?? expectedRun;
      if (id !== undefined) {
        if (typeof id !== 'string' || (expectedRun && id !== expectedRun)) throw new InputError('进度必须属于本次执行。');
      } else {
        const original = Number.isSafeInteger(input.message_id) && message.get(input.message_id);
        if (!original) throw new InputError('请传入本次 run_id，或引用一条有效的聊天室消息。');
        checkChannelAccess(member, original.channel);
        const open = db.prepare(`
          SELECT id FROM execution_runs WHERE member = ? AND channel = ? AND message_id = ? AND status IN ${ACTIVE}
          ORDER BY created_at DESC, rowid DESC LIMIT 1
        `).get(member, original.channel, original.id);
        id = open?.id ?? create({ member, message_id: original.id, channel: original.channel, source: 'manual', status: 'running' });
      }
      const run = byId.get(id);
      if (!run || run.member !== member) throw new InputError('找不到该成员可更新的执行。');
      if (run.finished_at !== null) throw new InputError('这次执行已结束。');
      if (input.message_id !== undefined && input.message_id !== run.message_id) throw new InputError('消息与执行不匹配。');
      milestone.run(stage, detail, percent, percent, now(), id);
      event(id, 'progress', [stage, percent !== null ? percent + '%' : null, detail].filter(Boolean).join(' · ') || '进度更新');
      if (status !== 'running' && run.source === 'manual') transition(id, status);
      return { ...byId.get(id) };
    });
  }

  function list(viewer, channel) {
    const clauses = [];
    const args = [];
    if (viewer !== 'owner') {
      clauses.push(viewer ? "(e.channel NOT LIKE 'dm:%' OR e.channel = ?)" : "e.channel NOT LIKE 'dm:%'");
      if (viewer) args.push('dm:' + viewer);
    }
    if (channel !== undefined) {
      const selected = requireChannel(config, channel);
      checkChannelAccess(viewer, selected);
      clauses.push('e.channel = ?');
      args.push(selected);
    }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
    return db.prepare(`
      SELECT e.*, r.id AS visible_result_id, t.task_id AS trigger_task, t.sender AS trigger_sender,
        CASE WHEN t.deleted_at IS NULL THEN substr(t.content, 1, 160) END AS trigger_content
      FROM execution_runs e
      LEFT JOIN messages r ON r.id = e.result_id AND r.deleted_at IS NULL
      LEFT JOIN messages t ON t.id = e.message_id ${where}
      ORDER BY (e.status IN ${ACTIVE}) DESC, e.created_at DESC, e.rowid DESC LIMIT 40
    `).all(...args).map(({ visible_result_id, trigger_task, trigger_content, ...run }) => ({
      ...run, result_id: visible_result_id, resume_command: resumeCommand(run.engine, run.session_id, config.responders?.[run.member]?.command),
      task_id: trigger_task ?? (trigger_content ? extractTaskId(trigger_content) : null),
      trigger_excerpt: trigger_content ? trigger_content.replace(/\s+/g, ' ').trim().slice(0, 80) : null,
    }));
  }

  return {
    preference, profiles, refreshCatalog, setProfile, create, transition, report, list,
    output(id) { const at = now(); output.run(at, at, id); },
    session(id, sessionId) {
      db.prepare('UPDATE execution_runs SET session_id = ?, updated_at = ? WHERE id = ? AND session_id IS NULL').run(sessionId, now(), id);
    },
    // 连接状态的依据：真实完成的执行、正在运行的输出，以及成员自己（非代贴）的发言。
    evidence(member) {
      const ok = db.prepare(`SELECT max(CASE WHEN status = 'completed' THEN finished_at ELSE last_output_at END) AS at
        FROM execution_runs WHERE member = ? AND status IN ('completed', 'running')`).get(member).at;
      const posted = db.prepare('SELECT created_at FROM messages WHERE sender = ? AND via_proxy = 0 ORDER BY id DESC LIMIT 1').get(member)?.created_at;
      const active = db.prepare(`SELECT created_at, last_output_at FROM execution_runs
        WHERE member = ? AND source <> 'manual' AND status IN ('starting', 'running') ORDER BY created_at DESC LIMIT 1`).get(member);
      const failed = db.prepare(`SELECT finished_at, model, effort, detail FROM execution_runs
        WHERE member = ? AND source <> 'manual' AND status IN ('failed', 'timed_out') ORDER BY finished_at DESC LIMIT 1`).get(member);
      const saved = Number(setting.get('connection.response.' + member)?.value ?? 0);
      return {
        last_response_at: Math.max(ok ?? 0, posted ? Date.parse(posted) : 0, saved) || null,
        active: active ?? null,
        failure: failed ? { at: failed.finished_at, model: failed.model, effort: failed.effort,
          reason: '上次执行失败：' + cleanText(failed.detail ?? '原因未知', config.redactNames) } : null,
      };
    },
    saveResponse(member, at) { saveSetting.run('connection.response.' + member, String(at)); },
    relaySetting() {
      return setting.get('dispatch.relay')?.value === 'on';
    },
    saveRelay(enabled) {
      saveSetting.run('dispatch.relay', enabled ? 'on' : 'off');
    },
    linkReply(reply) {
      if (reply.reply_to === null || reply.sender === 'owner') return;
      if (link.run(reply.id, now(), reply.sender, reply.channel, reply.reply_to).changes > 0) {
        const run = runOfReply.get(reply.sender, reply.channel, reply.reply_to);
        if (run) event(run.id, 'reply', '已回帖 #' + reply.id);
      }
    },
    event,
    // 执行详情：按原频道控制访问；私聊执行只对群主和该私聊成员可见。
    events(id, viewer = 'owner', after = 0) {
      const run = typeof id === 'string' ? byId.get(id) : null;
      if (!run || !visible(viewer, run.channel)) throw Object.assign(new InputError('找不到这次执行，或无权查看。'), { status: 404 });
      const since = Number.isSafeInteger(after) && after > 0 ? after : 0;
      const rows = db.prepare('SELECT id, at, kind, text FROM execution_events WHERE run_id = ? AND id > ? ORDER BY id LIMIT 500').all(id, since);
      const result = run.result_id ? db.prepare('SELECT id FROM messages WHERE id = ? AND deleted_at IS NULL').get(run.result_id) : null;
      return {
        run: { ...run, result_id: result?.id ?? null, resume_command: resumeCommand(run.engine, run.session_id, config.responders?.[run.member]?.command) },
        events: rows.map(row => ({ ...row, text: cleanText(row.text, config.redactNames) })),
      };
    },
    // 留存：只保留最近 KEEP_RUNS 次执行且 7 天内的详情。
    pruneEvents() {
      const cutoff = now() - KEEP_MS;
      return db.prepare(`
        DELETE FROM execution_events WHERE at < ? OR run_id NOT IN (
          SELECT id FROM execution_runs ORDER BY created_at DESC, rowid DESC LIMIT ?
        )
      `).run(cutoff, KEEP_RUNS).changes;
    },
    recover() {
      const at = now();
      db.prepare(`
        UPDATE execution_runs SET status = 'cancelled', detail = '本地服务中断，执行结果待确认。没有自动重新派单。', updated_at = ?, finished_at = ?
        WHERE source <> 'manual' AND status IN ${ACTIVE}
      `).run(at, at);
    },
  };
}
