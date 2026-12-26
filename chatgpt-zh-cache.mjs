#!/usr/bin/env node
// chatgpt-zh-cache.mjs —— 通过 CDP 给 ChatGPT（Codex）桌面版写入 Statsig 中文语言层缓存
//
// 原理：
//   界面读取 Statsig Layer 72216192 的 enable_i18n（缺失时默认 false）。
//   渲染进程的 Statsig SDK 启动时会读 localStorage 中的
//   statsig.cached.evaluations.<hash>。本脚本启动带临时调试端口的 ChatGPT，
//   通过 CDP 调 SDK 自己的 dataAdapter._writeToCache() 写入
//   {enable_i18n:true, locale_source:"IDE"}，刷新后使用应用自带的 zh-CN 资源，
//   然后正常退出应用。缓存保存在用户目录 ~/.config/Codex 下，不改安装包，
//   普通快捷方式启动即可生效。
//
// 用法：
//   node chatgpt-zh-cache.mjs             # 注入缓存并验证中文界面（需先完全退出 ChatGPT）
//   node chatgpt-zh-cache.mjs --restore   # 恢复注入前的 Statsig 缓存
//   node chatgpt-zh-cache.mjs --help
//
// 注意：
//   - 仅适用于 Linux 版 chatgpt（已在本机 chatgpt-26.1215.22330-1 验证）。
//   - 依赖未公开的 window.__STATSIG__.instances 内部接口，版本大改可能失效。
//   - 调试端口只绑定 127.0.0.1，并仅在注入期间存在。

import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';

const APP = process.env.CHATGPT_BIN || '/usr/bin/chatgpt';
const LAYER_ID = '72216192';
const RULE_ID = 'local-zh';
const BACKUP_PREFIX = '__chatgpt_zh_cache_backup__.';
const LAST_MOD_KEY = 'statsig.last_modified_time.evaluations';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(...args) {
  console.log('[chatgpt-zh]', ...args);
}

function isChatgptRunning() {
  try {
    const out = execFileSync('pgrep', ['-af', '^/usr/lib/chatgpt/ChatGPT( |$)'], {
      encoding: 'utf8',
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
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
      cacheKey: String(inst.dataAdapter._getCacheKey(inst._user)),
      stableID: String(inst._user.customIDs.stableID),
      layer: layer ? { value: layer.__value, reason: layer.details && layer.details.reason } : null,
    };
  } catch (e) {
    return { ok: false, err: String(e) };
  }
})()`;

async function waitForPage(port, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`, {
        signal: AbortSignal.timeout(1500),
      });
      const list = await res.json();
      const page = list.find(
        (t) => t.type === 'page' && t.url.startsWith('app://') && t.webSocketDebuggerUrl,
      );
      if (page) return page;
    } catch {
      /* app still starting */
    }
    await sleep(500);
  }
  throw new Error('等待 ChatGPT 调试页面超时');
}

async function waitForStatsig(cdp, timeoutMs) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await cdp.evaluate(STATSIG_STATE_EXPR);
      if (last?.ok) return last;
    } catch {
      /* page still loading */
    }
    await sleep(1000);
  }
  throw new Error('等待 Statsig 初始化超时: ' + JSON.stringify(last));
}

async function waitForChinese(cdp, timeoutMs) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await cdp.evaluate(`(() => {
        try {
          const S = window.__STATSIG__;
          const instances = S && S.instances ? Object.values(S.instances) : [];
          const inst = instances.find(i => i && i.dataAdapter &&
            typeof i.dataAdapter._getCacheKey === 'function' &&
            i._user && i._user.customIDs && i._user.customIDs.stableID);
          let layer = null;
          if (inst && inst.getLayer) {
            const l = inst.getLayer('${LAYER_ID}');
            layer = l ? { value: l.__value, reason: l.details && l.details.reason } : null;
          }
          const text = (document.querySelector('#root')?.innerText || '');
          return { lang: document.documentElement.lang, text: text.slice(0, 500), layer };
        } catch (e) {
          return { err: String(e) };
        }
      })()`);
      if (
        last &&
        last.lang === 'zh-CN' &&
        last.layer?.value?.enable_i18n === true &&
        /新聊天|文件|插件/.test(last.text || '')
      ) {
        return last;
      }
    } catch {
      /* reload in progress */
    }
    await sleep(1500);
  }
  throw new Error('等待中文界面超时: ' + JSON.stringify(last).slice(0, 800));
}

// Page.reload 会立即返回，此时 Runtime.evaluate 可能仍落在旧执行上下文里。
// 通过在旧页面打标记并等待标记消失，确认已经切到新页面，再继续校验。
async function reloadPage(cdp) {
  try {
    await cdp.evaluate('window.__chatgptzhReloadToken = "old"');
  } catch {
    /* 旧页面不可用也无妨 */
  }
  await cdp.send('Page.reload', { ignoreCache: true });
  const start = Date.now();
  while (Date.now() - start < 15000) {
    await sleep(200);
    try {
      const fresh = await cdp.evaluate(
        'typeof window.__chatgptzhReloadToken === "undefined"',
      );
      if (fresh === true) return;
    } catch {
      /* 导航中 */
    }
  }
}

async function launchWithDebugPort() {
  const port = await findFreePort();
  log(`启动 ChatGPT（临时 CDP 端口 ${port}）...`);
  const child = spawn(
    APP,
    [`--remote-debugging-port=${port}`, '--remote-allow-origins=*'],
    { stdio: 'ignore', env: process.env },
  );
  child.on('error', (err) => log('启动进程错误:', err.message));
  return { child, port };
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function stopApp(child) {
  if (!child || child.exitCode !== null) return;
  log('正常退出调试实例（SIGTERM）...');
  try {
    child.kill('SIGTERM');
  } catch {
    /* ignore */
  }
  const exited = await waitForExit(child, 15000);
  if (!exited) {
    log('进程未退出，强制结束...');
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    await waitForExit(child, 5000);
  }
}

async function withAppSession(fn) {
  if (isChatgptRunning()) {
    throw new Error('检测到 ChatGPT 正在运行，请先完全退出（含托盘）后再执行本工具');
  }
  const { child, port } = await launchWithDebugPort();
  let cdp = null;
  let failed = false;
  try {
    const page = await waitForPage(port, 90000);
    log('已连接调试页面:', page.url);
    cdp = new Cdp(page.webSocketDebuggerUrl);
    await cdp.connect();
    await fn({ cdp, child, port });
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    if (cdp) cdp.close();
    await stopApp(child);
    if (failed) log('本次执行失败，调试实例已关闭');
  }
}

async function apply() {
  await withAppSession(async ({ cdp }) => {
    log('等待 Statsig 初始化...');
    const before = await waitForStatsig(cdp, 90000);
    log('当前缓存键:', before.cacheKey.replace(/\d{4,}/g, '<N>'));
    log('当前语言层:', JSON.stringify(before.layer));

    const result = await cdp.evaluate(`(() => {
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
        const stored = localStorage.getItem(key);
        return { ok: true, key, wrote: !!stored, oursBefore: ours };
      } catch (e) {
        return { ok: false, err: String(e && e.stack || e) };
      }
    })()`);
    if (!result?.ok) throw new Error('写入 Statsig 缓存失败: ' + JSON.stringify(result));
    log('已写入 Statsig 语言层缓存，刷新页面验证...');

    await reloadPage(cdp);
    const ok = await waitForChinese(cdp, 120000);
    log('界面已是中文:', (ok.text || '').replace(/\s+/g, ' ').slice(0, 120));
    log('语言层状态:', JSON.stringify(ok.layer));
    await sleep(2500); // 等 localStorage 落盘
    log('完成。之后从普通快捷方式启动 ChatGPT 即可使用中文界面。');
  });
}

async function restore() {
  await withAppSession(async ({ cdp }) => {
    await waitForStatsig(cdp, 90000);
    const result = await cdp.evaluate(`(() => {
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
        const backupRaw = localStorage.getItem(backupKey);
        let info = 'no-change';
        const neutralEnvelope = () => {
          const now = Date.now();
          const neutral = {
            has_updates: true, time: now, feature_gates: {}, dynamic_configs: {},
            layer_configs: {}, param_stores: {}, sdk_flags: {}, exposures: {},
          };
          return {
            source: 'Network',
            data: JSON.stringify(neutral),
            receivedAt: now,
            stableID: inst._user.customIDs.stableID,
          };
        };
        if (backupRaw) {
          const backup = JSON.parse(backupRaw);
          if (backup.value === null || backup.value === undefined) {
            da._writeToCache(key, neutralEnvelope());
            info = 'neutralized';
          } else {
            localStorage.setItem(key, backup.value);
            info = 'restored';
            if (backup.lastModified === null || backup.lastModified === undefined) {
              localStorage.removeItem('${LAST_MOD_KEY}');
            } else {
              localStorage.setItem('${LAST_MOD_KEY}', backup.lastModified);
            }
          }
          localStorage.removeItem(backupKey);
        } else {
          const cur = localStorage.getItem(key);
          let ours = false;
          try {
            const env = cur ? JSON.parse(cur) : null;
            const data = env && env.data ? JSON.parse(env.data) : null;
            ours = !!(data && data.layer_configs && data.layer_configs['${LAYER_ID}'] &&
              data.layer_configs['${LAYER_ID}'].rule_id === '${RULE_ID}');
          } catch {}
          if (ours) {
            da._writeToCache(key, neutralEnvelope());
            info = 'neutralized-no-backup';
          }
        }
        return { ok: true, key, info };
      } catch (e) {
        return { ok: false, err: String(e && e.stack || e) };
      }
    })()`);
    if (!result?.ok) throw new Error('恢复失败: ' + JSON.stringify(result));
    log('已恢复 Statsig 缓存:', result.info);
    await reloadPage(cdp);
    let layerState = null;
    const start = Date.now();
    while (Date.now() - start < 90000) {
      try {
        layerState = await cdp.evaluate(STATSIG_STATE_EXPR);
        if (
          layerState?.ok &&
          layerState.layer &&
          !String(layerState.layer.reason || '').startsWith('Loading')
        ) {
          break;
        }
      } catch {
        /* page reloading */
      }
      await sleep(1000);
    }
    log('恢复后语言层状态:', JSON.stringify(layerState?.layer || null));
    await sleep(3000);
    log('恢复完成，请重新启动 ChatGPT。');
  });
}

const arg = process.argv[2] || '';
if (arg === '--help' || arg === '-h') {
  console.log(`用法:
  node chatgpt-zh-cache.mjs            注入中文到场缓存并验证（需先退出 ChatGPT）
  node chatgpt-zh-cache.mjs --restore  恢复注入前的 Statsig 缓存
  node chatgpt-zh-cache.mjs --help`);
  process.exit(0);
}

try {
  if (arg === '--restore') await restore();
  else if (arg === '' || arg === '--apply') await apply();
  else {
    console.error('未知参数:', arg);
    process.exit(2);
  }
} catch (err) {
  console.error('[chatgpt-zh] 错误:', err?.message || err);
  process.exit(1);
}
