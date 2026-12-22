import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../../config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PANEL_HTML = fs.readFileSync(path.join(__dirname, 'panel.html'), 'utf-8');

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('invalid json'));
      }
    });
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, x-token, x-admin-token, x-account-id, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  });
  res.end(JSON.stringify(payload));
}

function extractRequestToken(req) {
  const xToken = String(req.headers['x-token'] || '').trim();
  if (xToken) return xToken;
  const xAdminToken = String(req.headers['x-admin-token'] || '').trim();
  if (xAdminToken) return xAdminToken;
  const auth = String(req.headers.authorization || '').trim();
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  return '';
}

export function startHotReloadServer(scheduler) {
  const issuedAdminTokens = new Set();
  let helperAccountName = CONFIG.codeHelper.accountName || 'QQ农场';
  let helperAccountUin = String(CONFIG.codeHelper.uin || '').trim();
  let lastHelperSyncAt = 0;

  function buildHelperAccount() {
    const u = scheduler.client?.userInfo || null;
    const displayName = String(u?.name || helperAccountName || 'QQ农场').trim();
    const gid = String(u?.gid || '').trim();
    const uin = String(u?.uin || helperAccountUin || '').trim();
    return {
      id: String(CONFIG.codeHelper.accountId || 'default'),
      name: displayName,
      nick: displayName,
      platform: CONFIG.platform || 'qq',
      uin,
      gid,
      running: Boolean(scheduler.running && !scheduler.paused && !scheduler.guard?.circuitOpen),
      connected: Boolean(scheduler.client?.isConnected?.()),
      code: '',
    };
  }

  function isAuthorized(req) {
    const requireAuth = Boolean(CONFIG.hotReloadToken || CONFIG.codeHelper.password);
    if (!requireAuth) return true;
    const token = extractRequestToken(req);
    if (!token) return false;
    if (CONFIG.hotReloadToken && token === CONFIG.hotReloadToken) return true;
    if (issuedAdminTokens.has(token)) return true;
    return false;
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, x-token, x-admin-token, x-account-id, Authorization',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      });
      res.end();
      return;
    }

    const rawPath = String(req.url || '/').split('?')[0];
    const pathname = rawPath.replace(/\/+$/, '') || '/';

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = PANEL_HTML.replace(
        '__AUTO_PANEL_TOKEN__',
        () => String(CONFIG.hotReloadToken || '').replace(/['"\\<>&\r\n]/g, '')
      );
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // 公开探活与 QQFarmCodeHelper 登录接口
    if (req.method === 'GET' && pathname === '/api/ping') {
      sendJson(res, 200, { ok: true, data: { ok: true, uptime: process.uptime() } });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/game-version') {
      sendJson(res, 200, {
        ok: true,
        clientVersion: CONFIG.clientVersion,
        platform: CONFIG.platform,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/login') {
      try {
        const body = await readJson(req);
        const username = String(body.username || CONFIG.codeHelper.username || 'admin').trim();
        const password = String(body.password || '');
        const expectedPassword = CONFIG.codeHelper.password || CONFIG.hotReloadToken || '';

        if (expectedPassword && password !== expectedPassword) {
          sendJson(res, 401, { ok: false, error: '用户名或密码错误' });
          return;
        }
        const token = crypto.randomBytes(24).toString('hex');
        issuedAdminTokens.add(token);
        sendJson(res, 200, {
          ok: true,
          data: {
            token,
            role: 'admin',
            user: { username: username || 'admin' },
            mustChangePassword: false,
          },
        });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
      return;
    }

    if (!isAuthorized(req)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return;
    }

    try {
      if (req.method === 'GET' && pathname === '/api/auth/validate') {
        sendJson(res, 200, { ok: true, data: { valid: true } });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/user/me') {
        sendJson(res, 200, {
          ok: true,
          data: {
            username: CONFIG.codeHelper.username || 'admin',
            role: 'admin',
          },
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        sendJson(res, 200, {
          ...scheduler.getStatus(),
          helperInfo: {
            accountName: helperAccountName,
            username: CONFIG.codeHelper.username || 'admin',
            hasPassword: Boolean(CONFIG.codeHelper.password || CONFIG.hotReloadToken),
            lastSyncAt: lastHelperSyncAt,
          },
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/update-code') {
        const { code } = await readJson(req);
        if (!code) throw new Error('missing code');
        await scheduler.updateCode(String(code).trim());
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/action') {
        const { action } = await readJson(req);
        if (action === 'tick_now') scheduler.triggerNow();
        else if (action === 'pause') scheduler.setPaused(true);
        else if (action === 'resume') scheduler.setPaused(false);
        else throw new Error('unknown action');
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/config') {
        const { farm, risk } = await readJson(req);
        if (farm) Object.assign(CONFIG.farm, farm);
        if (risk) {
          if (Number.isInteger(risk.sleepStartHour)) CONFIG.risk.sleepStartHour = risk.sleepStartHour;
          if (Number.isInteger(risk.sleepEndHour)) CONFIG.risk.sleepEndHour = risk.sleepEndHour;
        }
        scheduler.log('已通过面板更新运行配置');
        sendJson(res, 200, { ok: true });
        return;
      }

      // ==================== QQFarmCodeHelper 兼容路由 ====================

      if (req.method === 'GET' && pathname === '/api/accounts') {
        sendJson(res, 200, {
          ok: true,
          data: { accounts: [buildHelperAccount()] },
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/accounts') {
        const body = await readJson(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const uin = typeof body.uin === 'string' ? body.uin.trim() : typeof body.qq === 'string' ? body.qq.trim() : '';
        const code = typeof body.code === 'string' ? body.code.trim() : '';
        if (name) helperAccountName = name;
        if (uin) helperAccountUin = uin;

        if (code) {
          lastHelperSyncAt = Date.now();
          scheduler.log(`[CodeHelper] 收到自动同步的新 Code${name ? `（${name}）` : ''}，正在热更新重连`);
          await scheduler.updateCode(code);
        } else if (!name) {
          throw new Error('缺少账号名称或登录 Code');
        }

        sendJson(res, 200, {
          ok: true,
          data: { accounts: [buildHelperAccount()] },
        });
        return;
      }

      const startMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/start$/);
      if (req.method === 'POST' && startMatch) {
        if (scheduler.paused) {
          scheduler.setPaused(false);
        } else if (!scheduler.running) {
          scheduler.start();
        } else if (!scheduler.guard?.circuitOpen) {
          scheduler.triggerNow();
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      const stopMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/stop$/);
      if (req.method === 'POST' && stopMatch) {
        scheduler.setPaused(true);
        sendJson(res, 200, { ok: true });
        return;
      }

      res.writeHead(404).end('Not Found');
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e.message });
    }
  });

  server.listen(CONFIG.hotReloadPort, CONFIG.hotReloadHost, () => {
    const port = CONFIG.hotReloadPort;
    const host = CONFIG.hotReloadHost;
    console.log(`[Panel] 控制台面板已启动: http://${host}:${port}`);
    if (host === '0.0.0.0' || host === '::') {
      console.log(`[Panel] 本机访问地址: http://127.0.0.1:${port}`);
      const nets = os.networkInterfaces();
      for (const infos of Object.values(nets)) {
        for (const info of infos || []) {
          if (info.family === 'IPv4' && !info.internal) {
            console.log(`[Panel] 局域网访问地址: http://${info.address}:${port}`);
          }
        }
      }
    }
  });

  return server;
}
