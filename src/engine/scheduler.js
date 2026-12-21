import { CONFIG } from '../../config.js';
import { DailyActions } from './dailyActions.js';
import { FriendActions } from './friendActions.js';
import { RanchActions } from './ranchActions.js';
import { PetActions } from './petActions.js';

export class FarmScheduler {
  constructor({ client, actions, guard, notify }) {
    this.client = client;
    this.actions = actions;
    this.guard = guard;
    this.notify = notify;
    this.daily = new DailyActions(client, guard, (m, lvl) => this.log(m, lvl));
    this.ranch = new RanchActions(client, guard, (m, lvl) => this.log(m, lvl));
    this.pets = new PetActions(client, guard, (m, lvl) => this.log(m, lvl));
    this.friends = new FriendActions(client, guard, (m, lvl) => this.log(m, lvl));
    this.timer = null;
    this.running = false;
    this.paused = false;

    this.state = 'INIT';
    this.nextWakeAt = 0;
    this.lastRunAt = 0;
    this.lastLandCount = 0;
    this.logs = [];
  }

  log(msg, level = 'INFO') {
    const line = `[${new Date().toLocaleTimeString()}] [${level}] ${msg}`;
    if (level === 'ERROR') console.error(line);
    else console.log(line);
    this.logs.push(line);
    if (this.logs.length > 120) this.logs.shift();
  }

  getStatus() {
    return {
      state: this.state,
      paused: this.paused,
      connected: this.client.isConnected(),
      userInfo: this.client.userInfo || null,
      circuitOpen: this.guard.circuitOpen,
      consecErrors: this.guard.consecErrors,
      nextWakeAt: this.nextWakeAt,
      lastRunAt: this.lastRunAt,
      lastLandCount: this.lastLandCount,
      hasCode: Boolean(this.client.code),
      config: {
        farm: CONFIG.farm,
        risk: {
          sleepStartHour: CONFIG.risk.sleepStartHour,
          sleepEndHour: CONFIG.risk.sleepEndHour,
        },
      },
      logs: this.logs,
    };
  }

  start() {
    this.running = true;
    this.paused = false;
    this.tick();
  }

  stop() {
    this.running = false;
    this.state = 'STOPPED';
    if (this.timer) clearTimeout(this.timer);
    this.client.close();
  }

  setPaused(flag) {
    this.paused = Boolean(flag);
    if (this.paused) {
      if (this.timer) clearTimeout(this.timer);
      this.state = 'PAUSED';
      this.nextWakeAt = 0;
      this.log('已手动暂停挂机（保持长连接心跳，停止农场操作）');
    } else {
      this.log('已恢复挂机，准备执行巡检');
      this.tick();
    }
  }

  triggerNow() {
    if (this.paused) {
      this.log('当前处于暂停状态，请先恢复挂机', 'WARN');
      return;
    }
    if (this.guard.circuitOpen) {
      this.log('当前处于熔断状态，请先更新 code', 'WARN');
      return;
    }
    this.log('收到手动巡检指令，立即执行');
    if (this.timer) clearTimeout(this.timer);
    this.tick();
  }

  async updateCode(newCode) {
    this.log('收到新 code，重置熔断器并准备重连');
    if (this.timer) clearTimeout(this.timer);
    this.guard.resetCircuit();
    this.client.setCode(newCode);
    this.client.close();
    this.paused = false;
    if (this.running) this.tick();
  }

  async tick() {
    if (!this.running || this.paused) return;

    if (this.guard.circuitOpen) {
      this.state = 'CIRCUIT_OPEN';
      this.nextWakeAt = 0;
      this.log('当前处于熔断状态，等待热更新 code...', 'WARN');
      return;
    }

    const sleepMs = this.guard.getSleepWindowRemainingMs();
    if (sleepMs > 0) {
      this.state = 'NIGHT_SLEEP';
      this.log(`进入夜间休眠（保持长连接心跳，停止操作），约 ${Math.round(sleepMs / 60000)} 分钟后唤醒`);
      this.scheduleNext(sleepMs);
      return;
    }

    try {
      this.state = 'WORKING';
      this.nextWakeAt = 0;

      if (!this.client.isConnected()) {
        this.log('正在连接农场 WebSocket...');
        await this.client.connect();
      }

      let allLands = await this.actions.fetchLands();
      const socialEventIds = (allLands.socialEvents || [])
        .map((e) => Number(e.item_id || 0))
        .filter((n) => n > 0);
      let lands = allLands.filter((l) => l.unlocked);
      this.lastLandCount = lands.length;
      let opCount = 0;
      let mutated = false;

      // 1. 可选：自动解锁 / 升级土地
      if (CONFIG.farm.autoUnlockUpgradeLand) {
        for (const l of allLands) {
          if (!l.unlocked && l.couldUnlock) {
            await this.guard.waitAction();
            await this.actions.unlockLand(l.id).catch(() => {});
            opCount++;
            mutated = true;
          } else if (l.unlocked && l.couldUpgrade) {
            await this.guard.waitAction();
            await this.actions.upgradeLand(l.id).catch(() => {});
            opCount++;
            mutated = true;
          }
        }
      }

      // 2. 收获 -> 铲除 -> 预选/买种 -> 种植 -> 施肥 -> 照料
      let emptyCount = 0;
      for (const land of lands) {
        if (CONFIG.farm.autoHarvest && land.isMature) {
          await this.guard.waitAction();
          await this.actions.harvest(land.id);
          land.isMature = false;
          land.isWithered = true;
          opCount++;
          mutated = true;
        }
        if (CONFIG.farm.autoClear && land.isWithered) {
          await this.guard.waitAction();
          await this.actions.clear(land.id);
          land.isWithered = false;
          land.isEmpty = true;
          opCount++;
          mutated = true;
        }
        if (land.isEmpty) emptyCount++;
      }

      let chosenSeedId = 0;
      if (CONFIG.farm.autoPlant && emptyCount > 0) {
        chosenSeedId = await this.actions.resolveSeedToPlant(emptyCount);
      }

      let frogHandled = false;
      for (const land of lands) {
        if (CONFIG.farm.autoPlant && land.isEmpty) {
          await this.guard.waitAction();
          await this.actions.plantBestSeed(land.id, chosenSeedId);
          land.isEmpty = false;
          opCount++;
          mutated = true;
          if (CONFIG.farm.autoFertilize) {
            await this.guard.waitAction();
            const fert = await this.actions.fertilize(land.id);
            if (fert) opCount++;
          }
        }
        if (CONFIG.farm.autoCare && (land.needsCare || (!frogHandled && socialEventIds.length > 0))) {
          await this.guard.waitAction();
          await this.actions.care(land, frogHandled ? [] : socialEventIds);
          frogHandled = true;
          opCount++;
          mutated = true;
        }
      }

      // 3. 仓库出售、开化肥礼包、每日任务、邮箱、免费礼包
      await this.daily.runRoutine();

      // 4. 牧场自动化（清理、收获、生产、补牧草、售卖、任务）
      await this.ranch.runRoutine();

      // 5. 宠物看护（领同气连枝礼包、自动喂狗粮）
      await this.pets.runRoutine();

      // 6. 好友申请、帮扶、可选偷菜
      await this.friends.runRoutine();

      if (mutated) {
        await this.guard.waitAction();
        allLands = await this.actions.fetchLands();
        lands = allLands.filter((l) => l.unlocked);
        this.lastLandCount = lands.length;
      }

      let earliestMatureMs = Infinity;
      for (const land of lands) {
        if (land.matureAtMs > Date.now() && land.matureAtMs < earliestMatureMs) {
          earliestMatureMs = land.matureAtMs;
        }
      }

      this.guard.recordSuccess();
      this.lastRunAt = Date.now();

      let waitMs =
        earliestMatureMs === Infinity
          ? 15 * 60 * 1000
          : Math.max(30_000, earliestMatureMs - Date.now());
      waitMs += this.guard.getWakeupDelayMs();

      this.state = 'SLEEPING';
      this.log(
        `本轮完成（共 ${lands.length} 块地，执行 ${opCount} 次田间操作），下次唤醒: ${new Date(Date.now() + waitMs).toLocaleTimeString()}`
      );
      this.scheduleNext(waitMs);
    } catch (err) {
      this.log(`作业异常: ${err.message}`, 'ERROR');
      if (this.guard.shouldTrip(err)) {
        this.state = 'CIRCUIT_OPEN';
        this.nextWakeAt = 0;
        this.client.close();
        await this.notify(`【QQ农场熔断】请重新抓包更新 code。原因: ${err.message}`);
        return;
      }
      const backoff = this.guard.getBackoffMs();
      this.state = 'SLEEPING';
      this.log(`普通异常，${Math.round(backoff / 1000)} 秒后退避重试`, 'WARN');
      this.scheduleNext(backoff);
    }
  }

  scheduleNext(ms) {
    if (this.timer) clearTimeout(this.timer);
    this.nextWakeAt = Date.now() + ms;
    this.timer = setTimeout(() => this.tick(), ms);
  }
}
