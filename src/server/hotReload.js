import http from 'node:http';
import fs from 'node:fs';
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

export function startHotReloadServer(scheduler) {
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PANEL_HTML);
      return;
    }

    if (CONFIG.hotReloadToken && req.headers['x-token'] !== CONFIG.hotReloadToken) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }

    try {
      if (req.method === 'GET' && req.url === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(scheduler.getStatus()));
        return;
      }

      if (req.method === 'POST' && req.url === '/update-code') {
        const { code } = await readJson(req);
        if (!code) throw new Error('missing code');
        await scheduler.updateCode(code.trim());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && req.url === '/api/action') {
        const { action } = await readJson(req);
        if (action === 'tick_now') scheduler.triggerNow();
        else if (action === 'pause') scheduler.setPaused(true);
        else if (action === 'resume') scheduler.setPaused(false);
        else throw new Error('unknown action');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && req.url === '/api/config') {
        const { farm, risk } = await readJson(req);
        if (farm) Object.assign(CONFIG.farm, farm);
        if (risk) {
          if (Number.isInteger(risk.sleepStartHour)) CONFIG.risk.sleepStartHour = risk.sleepStartHour;
          if (Number.isInteger(risk.sleepEndHour)) CONFIG.risk.sleepEndHour = risk.sleepEndHour;
        }
        scheduler.log('已通过面板更新运行配置');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404).end('Not Found');
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  });

  server.listen(CONFIG.hotReloadPort, CONFIG.hotReloadHost, () => {
    console.log(`[Panel] 控制台面板已启动: http://${CONFIG.hotReloadHost}:${CONFIG.hotReloadPort}`);
  });
}
