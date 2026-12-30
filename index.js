import { installLogger } from './src/logger.js';
installLogger();

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CONFIG } from './config.js';
import { FarmClient } from './src/protocol/client.js';
import { FarmActions } from './src/engine/farmActions.js';
import { RiskGuard } from './src/risk/guard.js';
import { FarmScheduler } from './src/engine/scheduler.js';
import { startHotReloadServer } from './src/server/hotReload.js';
import { sendAlert } from './src/notify/notifier.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const REF_REPOS = ['qq-farm-bot-li'];

async function checkSingleRefRepo(repoName) {
  const refDir = path.join(__dirname, repoName);
  if (!fs.existsSync(path.join(refDir, '.git'))) return;

  const git = (args) =>
    execFileAsync('git', ['-C', refDir, ...args], { timeout: 8000 }).then((r) => r.stdout.trim());

  try {
    await git(['fetch', '--depth=1', 'origin', '--quiet']);
    const localHead = await git(['rev-parse', 'HEAD']);
    const upstreamHead = await git(['rev-parse', '@{u}']).catch(() =>
      git(['rev-parse', 'origin/HEAD'])
    );
    if (!localHead || !upstreamHead) return;

    if (localHead !== upstreamHead) {
      const latest = await git(['log', '-n', '1', '--format=%h %s', upstreamHead]).catch(
        () => upstreamHead.slice(0, 7)
      );
      console.warn(
        `[RefCheck] ${repoName} 有新提交 (${localHead.slice(0, 7)} -> ${latest})`
      );
    }
  } catch {
    // 离线或拉取超时静默跳过
  }
}

async function checkRefRepoUpdate() {
  await Promise.allSettled(REF_REPOS.map((name) => checkSingleRefRepo(name)));
}

const initialCode = process.env.FARM_CODE || '';
const client = new FarmClient(initialCode);
const actions = new FarmActions(client);
const guard = new RiskGuard();
const scheduler = new FarmScheduler({
  client,
  actions,
  guard,
  notify: sendAlert,
});

function msUntilNextNoon() {
  const now = new Date();
  const next = new Date(now);
  next.setHours(12, 0, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return Math.max(1000, next.getTime() - now.getTime());
}

let refCheckTimer = null;
function scheduleDailyRefCheck() {
  refCheckTimer = setTimeout(() => {
    checkRefRepoUpdate().finally(() => scheduleDailyRefCheck());
  }, msUntilNextNoon());
  refCheckTimer.unref?.();
}

checkRefRepoUpdate();
scheduleDailyRefCheck();

startHotReloadServer(scheduler);
scheduler.start();

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[Main] 收到退出信号(${signal})，正在优雅关闭...`);
  if (refCheckTimer) clearTimeout(refCheckTimer);
  scheduler.stop();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
