import { installLogger } from './src/logger.js';
installLogger();

import { FarmClient } from './src/protocol/client.js';
import { FarmActions } from './src/engine/farmActions.js';
import { RiskGuard } from './src/risk/guard.js';
import { FarmScheduler } from './src/engine/scheduler.js';
import { startHotReloadServer } from './src/server/hotReload.js';
import { sendAlert } from './src/notify/notifier.js';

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

startHotReloadServer(scheduler);
scheduler.start();

process.on('SIGINT', () => {
  console.log('\n[Main] 收到退出信号，正在优雅关闭...');
  scheduler.stop();
  process.exit(0);
});
