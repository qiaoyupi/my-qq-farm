import { installLogger, printBanner } from './src/logger.js';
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

async function checkRefRepoUpdate() {
  const refDir = path.join(__dirname, 'qq-farm-bot-li');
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
        `[RefCheck] 参考项目 qq-farm-bot-li 有新代码 (${localHead.slice(0, 7)} -> ${latest})，可执行: git -C qq-farm-bot-li pull --ff-only 或 ./scripts/sync-proto.sh`
      );
    } else {
      console.log(`[RefCheck] 参考项目 qq-farm-bot-li 已是最新 (${localHead.slice(0, 7)})`);
    }
  } catch (e) {
    console.warn(`[RefCheck] 检查 qq-farm-bot-li 更新跳过: ${e.message}`);
  }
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

const sleepRange = `${String(CONFIG.risk.sleepStartHour).padStart(2, '0')}:00~${String(CONFIG.risk.sleepEndHour).padStart(2, '0')}:00`;
printBanner({
  title: 'QQ 经典农场 · 自动挂机服务',
  details: [
    `版本: ${CONFIG.clientVersion} (${CONFIG.platform.toUpperCase()})   夜间低频: ${sleepRange}`,
    `施肥: ${CONFIG.farm.fertilizerMode || 'normal'}   好友牧场每轮: ${CONFIG.farm.friendRanchMaxPerRound || 3} 家   热更新端口: ${CONFIG.hotReloadPort}`,
  ],
});

checkRefRepoUpdate();
startHotReloadServer(scheduler);
scheduler.start();

process.on('SIGINT', () => {
  console.log('\n[Main] 收到退出信号，正在优雅关闭...');
  scheduler.stop();
  process.exit(0);
});
