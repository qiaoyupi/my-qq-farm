import { CONFIG } from '../../config.js';
import { writeLog, getLogs } from '../logger.js';
import { DailyActions } from './dailyActions.js';
import { FriendActions } from './friendActions.js';
import { RanchActions } from './ranchActions.js';
import { PetActions } from './petActions.js';
import { TravelActions } from './travelActions.js';
import { QingMeiActions } from './qingmeiActions.js';

export class FarmScheduler {
  constructor({ client, actions, guard, notify }) {
    this.client = client;
    this.actions = actions;
    this.guard = guard;
    this.notify = notify;
    this.daily = new DailyActions(client, guard, (m, lvl) => this.log(m, lvl));
    this.qingmei = new QingMeiActions(client, guard, (m, lvl) => this.log(m, lvl));
    this.ranch = new RanchActions(client, guard, (m, lvl) => this.log(m, lvl));
    this.pets = new PetActions(client, guard, (m, lvl) => this.log(m, lvl));
    this.travel = new TravelActions(client, guard, (m, lvl) => this.log(m, lvl));
    this.friends = new FriendActions(client, guard, (m, lvl) => this.log(m, lvl));
    this.timer = null;
    this.running = false;
    this.paused = false;

    this.state = 'INIT';
    this.nextWakeAt = 0;
    this.lastRunAt = 0;
    this.lastLandCount = 0;
    this.logSeq = 0;
    this.nightCategoryIdx = 0;
    this.nextNightCategoryAt = 0;

    this.client.onKickout = (reason) => {
      this.guard.circuitOpen = true;
      this.state = 'CIRCUIT_OPEN';
      this.nextWakeAt = 0;
      if (this.timer) clearTimeout(this.timer);
      this.client.close();
      this.notify(`【QQ农场熔断】账号被踢下线，请重新抓包更新 code。原因: ${reason}`).catch(() => {});
    };
  }

  log(msg, level = 'INFO') {
    this.logSeq++;
    writeLog(msg, level);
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
      logs: getLogs(),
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
    this.nextNightCategoryAt = 0;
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
    this.nextNightCategoryAt = 0;
    if (this.running) this.tick();
  }

  async runFarmCategory() {
    let allLands = await this.actions.fetchLands();
    const socialEventIds = (allLands.socialEvents || [])
      .map((e) => Number(e.item_id || 0))
      .filter((n) => n > 0);
    let lands = allLands.filter((l) => l.unlocked);
    this.lastLandCount = lands.length;
    let opCount = 0;
    let mutated = false;

    // 1. 可选：自动解锁 / 升级土地（模拟手动点击，每块间隔约 1.6 秒）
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
        try {
          await this.actions.harvest(land.id);
          land.isMature = false;
          land.isWithered = true;
          opCount++;
          mutated = true;
        } catch (e) {
          this.log(`[农田] 地块 #${land.id} 收获跳过: ${e.message}`, 'WARN');
        }
      }
      if (CONFIG.farm.autoClear && land.isWithered) {
        await this.guard.waitAction();
        try {
          await this.actions.clear(land.id);
          land.isWithered = false;
          land.isEmpty = true;
          opCount++;
          mutated = true;
        } catch (e) {
          this.log(`[农田] 地块 #${land.id} 铲除跳过: ${e.message}`, 'WARN');
        }
      }
      if (land.isEmpty) emptyCount++;
    }

    let chosenSeedId = 0;
    const exhaustedSeedIds = new Set();
    if (CONFIG.farm.autoPlant && emptyCount > 0) {
      chosenSeedId = await this.actions.resolveSeedToPlant(emptyCount, exhaustedSeedIds);
    }

    let frogHandled = false;
    let remainingEmpty = emptyCount;
    for (const land of lands) {
      if (CONFIG.farm.autoPlant && land.isEmpty) {
        await this.guard.waitAction();
        try {
          chosenSeedId = await this.actions.plantBestSeed(
            land.id,
            chosenSeedId,
            remainingEmpty,
            exhaustedSeedIds
          );
          land.isEmpty = false;
          remainingEmpty = Math.max(0, remainingEmpty - 1);
          opCount++;
          mutated = true;
          if (CONFIG.farm.autoFertilize) {
            await this.guard.waitAction();
            const fert = await this.actions.fertilize(land.id);
            if (fert) opCount++;
          }
        } catch (e) {
          // 单块地种植失败（如金币不足）仅记录告警，不中断整轮巡检、不断开长连接
          this.log(`[农田] 地块 #${land.id} 种植跳过: ${e.message}`, 'WARN');
          chosenSeedId = 0;
        }
      }
      if (CONFIG.farm.autoCare && (land.needsCare || (!frogHandled && socialEventIds.length > 0))) {
        await this.guard.waitAction();
        await this.actions.care(land, frogHandled ? [] : socialEventIds).catch((e) => {
          this.log(`[农田] 地块 #${land.id} 照料跳过: ${e.message}`, 'WARN');
        });
        frogHandled = true;
        opCount++;
        mutated = true;
      }
    }

    if (mutated) {
      await this.guard.waitAction();
      allLands = await this.actions.fetchLands();
      lands = allLands.filter((l) => l.unlocked);
      this.lastLandCount = lands.length;
    }

    return { lands, opCount };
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

    const isNight = this.guard.isNightWindow();
    if (isNight && this.nextNightCategoryAt > Date.now()) {
      this.state = 'SLEEPING';
      this.scheduleNext(Math.max(5_000, this.nextNightCategoryAt - Date.now()));
      return;
    }

    try {
      this.state = 'WORKING';
      this.nextWakeAt = 0;

      if (!this.client.isConnected()) {
        this.log('正在连接农场 WebSocket...');
        await this.client.connect();
      }

      if (!isNight) {
        // 白天：5 大类正常顺序集中完成，单次操作仅保留约 1.6 秒拟人间隔
        this.nightCategoryIdx = 0;
        this.nextNightCategoryAt = 0;

        const { lands, opCount } = await this.runFarmCategory();
        await this.daily.runRoutine();
        await this.qingmei.runRoutine();
        await this.ranch.runRoutine();
        await this.pets.runRoutine();
        await this.travel.runRoutine();
        await this.friends.runRoutine();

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
        return;
      }

      // 夜间（1:00~7:00）：按操作类别隔离，每完成一类实际操作后间隔 2~5 分钟再做下一类
      const categories = [
        {
          name: '农田种收',
          run: async () => {
            const { opCount } = await this.runFarmCategory();
            return opCount > 0;
          },
        },
        {
          name: '仓库与日常',
          run: async () => {
            const before = this.logSeq;
            await this.daily.runRoutine();
            await this.qingmei.runRoutine();
            return this.logSeq > before;
          },
        },
        {
          name: '牧场',
          run: async () => {
            const before = this.logSeq;
            await this.ranch.runRoutine();
            return this.logSeq > before;
          },
        },
        {
          name: '宠物',
          run: async () => {
            const before = this.logSeq;
            await this.pets.runRoutine();
            await this.travel.runRoutine();
            return this.logSeq > before;
          },
        },
        {
          name: '好友农场',
          run: async () => {
            const before = this.logSeq;
            await this.friends.runRoutine();
            return this.logSeq > before;
          },
        },
      ];

      let executedName = '';
      for (let step = 0; step < categories.length; step++) {
        const idx = (this.nightCategoryIdx + step) % categories.length;
        const cat = categories[idx];
        const didWork = await cat.run();
        if (didWork) {
          executedName = cat.name;
          this.nightCategoryIdx = (idx + 1) % categories.length;
          break;
        }
      }

      this.guard.recordSuccess();
      this.lastRunAt = Date.now();

      if (executedName) {
        const delayMs = this.guard.getNightDelayMs();
        this.nextNightCategoryAt = Date.now() + delayMs;
        this.state = 'SLEEPING';
        this.log(
          `[夜间按类隔离] 已完成【${executedName}】，下一类操作将在 ${this.guard.formatDelay(delayMs)} 后执行`
        );
        this.scheduleNext(delayMs);
        return;
      }

      // 所有类别本轮都无事可做，按正常成熟时间 + 夜间 2~5 分钟随机延迟等待
      const allLands = await this.actions.fetchLands();
      const lands = allLands.filter((l) => l.unlocked);
      this.lastLandCount = lands.length;
      let earliestMatureMs = Infinity;
      for (const land of lands) {
        if (land.matureAtMs > Date.now() && land.matureAtMs < earliestMatureMs) {
          earliestMatureMs = land.matureAtMs;
        }
      }
      let waitMs =
        earliestMatureMs === Infinity
          ? 15 * 60 * 1000
          : Math.max(30_000, earliestMatureMs - Date.now());
      waitMs += this.guard.getNightDelayMs();
      this.nextNightCategoryAt = 0;

      this.state = 'SLEEPING';
      this.log(
        `[夜间低频] 本轮无待办操作，下次唤醒: ${new Date(Date.now() + waitMs).toLocaleTimeString()}`
      );
      this.scheduleNext(waitMs);
    } catch (err) {
      this.log(`作业异常: ${err.message}`, 'ERROR');
      if (this.guard.shouldTrip(err, this.client.isConnected())) {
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
