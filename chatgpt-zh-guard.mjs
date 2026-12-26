#!/usr/bin/env node
// chatgpt-zh-guard.mjs —— ChatGPT 中文界面启动守护
//
// 由 chatgpt-zh-launcher.sh 在启动 ChatGPT（带临时 CDP 端口）后拉起：
//   - 监听本机 127.0.0.1 调试端口中的 app:// 页面；
//   - 检查 Statsig Layer 72216192 的 enable_i18n；
//   - 若未启用（首次运行 / 缓存被清 / 被远程配置覆盖），写入用户目录中的
//     Statsig 缓存并刷新一次页面（仅启动后前 3 分钟内自动刷新）；
//   - 守护在 ChatGPT 主进程退出后自动结束。
//
// 用法（由启动器调用，不要直接运行）：
//   node chatgpt-zh-guard.mjs --port <port> --pid <pid>

import fs from 'node:fs';

const LAYER_ID = '72216192';
const RULE_ID = 'local-zh';
const BACKUP_PREFIX = '__chatgpt_zh_cache_backup__.';
const LAST_MOD_KEY = 'statsig.last_modified_time.evaluations';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') out.port = Number(argv[++i]);
    else if (argv[i] === '--pid') out.pid = Number(argv[++i]);
  }
  return out;
}

const { port, pid: appPid } = parseArgs(process.argv.slice(2));
if (!port || !appPid) {
  console.error('用法: chatgpt-zh-guard.mjs --port <port> --pid <pid>');
  process.exit(2);
}

function appAlive() {
  try {
    process.kill(appPid, 0);
  } catch {
    return false;
  }
  try {
    const cmdline = fs.readFileSync(`/proc/${appPid}/cmdline`, 'utf8');
    return cmdline.includes('/usr/lib/chatgpt/ChatGPT') || cmdline.includes('/usr/bin/chatgpt');
  } catch {
    return true;
  }
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.closed = false;
    this.nextId = 1;
    this.pending = new Map();
    this.ws.onclose = () => {
      this.closed = true;
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error('CDP 连接已关闭'));
      }
      this.pending.clear();
    };
    this.ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    };
  }

  connect() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 10000);
      this.ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      this.ws.onerror = (err) => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket 连接失败: ' + (err?.message || 'unknown')));
      };
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('CDP 连接已关闭'));
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, 20000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          '页面脚本执行异常',
      );
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

const STATSIG_STATE_EXPR = `(() => {
  try {
    const S = window.__STATSIG__;
    const instances = S && S.instances ? Object.values(S.instances) : [];
    const inst = instances.find(i => i && i.dataAdapter &&
      typeof i.dataAdapter._getCacheKey === 'function' &&
      typeof i.dataAdapter._writeToCache === 'function' &&
      i._user && i._user.customIDs && i._user.customIDs.stableID);
    if (!inst) return { ok: false, count: instances.length };
    const layer = inst.getLayer ? inst.getLayer('${LAYER_ID}') : null;
    return {
      ok: true,
      layer: layer ? { value: layer.__value, reason: layer.details && layer.details.reason } : null,
    };
  } catch (e) {
    return { ok: false, err: String(e) };
  }
})()`;

const INJECT_EXPR = `(() => {
  try {
    const S = window.__STATSIG__;
    const instances = S && S.instances ? Object.values(S.instances) : [];
    const inst = instances.find(i => i && i.dataAdapter &&
      typeof i.dataAdapter._getCacheKey === 'function' &&
      typeof i.dataAdapter._writeToCache === 'function' &&
      i._user && i._user.customIDs && i._user.customIDs.stableID);
    if (!inst) return { ok: false, err: 'Statsig 实例不存在' };
    const da = inst.dataAdapter;
    const key = da._getCacheKey(inst._user);
    const backupKey = '${BACKUP_PREFIX}' + key;
    const current = localStorage.getItem(key);
    const lastModifiedBefore = localStorage.getItem('${LAST_MOD_KEY}');
    let curData = null;
    let curEnvelope = null;
    try { curEnvelope = current ? JSON.parse(current) : null; } catch {}
    try { curData = curEnvelope && curEnvelope.data ? JSON.parse(curEnvelope.data) : null; } catch {}
    const ours = !!(curData && curData.layer_configs && curData.layer_configs['${LAYER_ID}'] &&
      curData.layer_configs['${LAYER_ID}'].rule_id === '${RULE_ID}');
    if (!localStorage.getItem(backupKey)) {
      localStorage.setItem(backupKey, JSON.stringify({
        value: ours ? null : current,
        lastModified: lastModifiedBefore,
      }));
    }
    const now = Date.now();
    const value = { enable_i18n: true, locale_source: 'IDE' };
    let resp;
    if (curData && typeof curData === 'object') {
      resp = curData;
      resp.has_updates = true;
      resp.time = now;
      resp.feature_gates = resp.feature_gates || {};
      resp.dynamic_configs = resp.dynamic_configs || {};
      resp.layer_configs = resp.layer_configs || {};
      resp.param_stores = resp.param_stores || {};
      resp.sdk_flags = resp.sdk_flags || {};
      resp.exposures = resp.exposures || {};
    } else {
      resp = {
        has_updates: true, time: now, feature_gates: {}, dynamic_configs: {},
        layer_configs: {}, param_stores: {}, sdk_flags: {}, exposures: {},
      };
    }
    resp.dynamic_configs['${LAYER_ID}'] = {
      name: '${LAYER_ID}', rule_id: '${RULE_ID}', value, secondary_exposures: [],
    };
    resp.layer_configs['${LAYER_ID}'] = {
      name: '${LAYER_ID}', rule_id: '${RULE_ID}', group: '${RULE_ID}', value, secondary_exposures: [],
    };
    const envelope = {
      source: 'Network',
      data: JSON.stringify(resp),
      receivedAt: now,
      stableID: inst._user.customIDs.stableID,
    };
    da._writeToCache(key, envelope);
    return { ok: true, wrote: !!localStorage.getItem(key) };
  } catch (e) {
    return { ok: false, err: String((e && e.stack) || e) };
  }
})()`;

const sessions = new Map();
const startedAt = Date.now();
let lastAliveCheck = 0;
let alive = true;

async function ensureTarget(target) {
  let s = sessions.get(target.id);
  if (s && s.cdp.closed) {
    sessions.delete(target.id);
    s = undefined;
  }
  if (!s) {
    s = {
      cdp: new Cdp(target.webSocketDebuggerUrl),
      lastEval: 0,
      lastReload: 0,
      reloads: 0,
      lastStatus: '',
    };
    await s.cdp.connect();
    sessions.set(target.id, s);
    log('已连接页面:', target.url);
  }
  if (Date.now() - s.lastEval < 2000) return;
  s.lastEval = Date.now();

  let state;
  try {
    state = await s.cdp.evaluate(STATSIG_STATE_EXPR);
  } catch {
    return;
  }
  if (!state?.ok) return;

  const layerValue = state.layer?.value;
  const reason = state.layer?.reason || 'unknown';
  if (layerValue && layerValue.enable_i18n === true) {
    if (s.lastStatus !== 'enabled') {
      log('中文语言层已生效（' + reason + '）');
      s.lastStatus = 'enabled';
    }
    return;
  }

  if (s.lastStatus === 'giveup') return;
  if (Date.now() - s.lastReload < 20000) return;
  if (s.reloads >= 3) {
    log('已尝试 ' + s.reloads + ' 次，语言层仍未生效（' + reason + '），停止自动重试');
    s.lastStatus = 'giveup';
    return;
  }

  try {
    const res = await s.cdp.evaluate(INJECT_EXPR);
    if (!res?.ok) {
      log('写入语言层缓存失败:', JSON.stringify(res));
      s.reloads++;
      s.lastReload = Date.now();
      return;
    }
    s.reloads++;
    s.lastReload = Date.now();
    log('已写入语言层缓存（当前状态: ' + reason + '）');
    s.lastStatus = 'injecting';
    if (Date.now() - startedAt < 180000) {
      await s.cdp.send('Page.reload', { ignoreCache: true });
      s.lastEval = Date.now() + 5000; // 等旧执行上下文销毁，避免误判旧页面状态
      log('已刷新页面，等待中文界面加载');
    } else {
      log('应用已运行较久，本次不强制刷新；之后打开的页面将使用中文缓存');
      s.lastStatus = 'written';
    }
  } catch (err) {
    log('注入/刷新出错:', err.message);
  }
}

log('守护启动: CDP 端口', port, '主进程', appPid);
while (alive) {
  const now = Date.now();
  if (now - lastAliveCheck > 1000) {
    lastAliveCheck = now;
    alive = appAlive();
    if (!alive) break;
  }
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json`, {
      signal: AbortSignal.timeout(1500),
    });
    const targets = await res.json();
    const pages = targets.filter(
      (t) => t.type === 'page' && t.url.startsWith('app://') && t.webSocketDebuggerUrl,
    );
    const ids = new Set(pages.map((t) => t.id));
    for (const [id, s] of sessions) {
      if (!ids.has(id)) {
        s.cdp.close();
        sessions.delete(id);
        log('页面已关闭，断开连接');
      }
    }
    for (const t of pages) {
      try {
        await ensureTarget(t);
      } catch (err) {
        log('目标处理失败:', err.message);
      }
    }
  } catch {
    /* 启动中或应用正在退出，忽略 */
  }
  await sleep(2000);
}

log('ChatGPT 已退出，守护结束');
for (const s of sessions.values()) s.cdp.close();
