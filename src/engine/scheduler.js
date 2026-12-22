import { CONFIG } from '../../config.js';
import { writeLog, getLogs } from '../logger.js';
import { DailyActions } from './dailyActions.js';
import { FriendActions } from './friendActions.js';
import { RanchActions } from './ranchActions.js';
import { PetActions } from './petActions.js';
import { TravelActions } from './travelActions.js';
import { QingMeiActions } from './qingmeiActions.js';

function randBetween(minMs, maxMs) {
  return minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs + 1));
}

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
    this.nextWakeReason = '';
    this.lastRunAt = 0;
    this.lastLandCount = 0;
    this.logSeq = 0;
    this.nightCategoryIdx = 0;
    this.nextNightCategoryAt = 0;

    // 多模块独立调度时间表（对齐源站：农田、牧场、好友、日常各自独立到期，取最早唤醒）
    this.nextFarmAt = 0;
    this.nextFarmMatureAt = Infinity;
    this.nextRanchAt = 0;
    this.nextFriendAt = 0;
    this.nextDailyAt = 0;
    this.initialRunDone = false;

    this.client.onKickout = (reason) => {
      this.guard.circuitOpen = true;
      this.state = 'CIRCUIT_OPEN';
      this.nextWakeAt = 0;
      this.nextWakeReason = '';
      if (this.timer) clearTimeout(this.timer);
      this.client.close();
      this.notify(`【QQ农场熔断】账号被踢下线，请重新抓包更新 code。原因: ${reason}`).catch(() => {});
    };
  }

  log(msg, level = 'INFO') {
    this.logSeq++;
    writeLog(msg, level);
  }

  resetModuleSchedules() {
    this.nextFarmAt = 0;
    this.nextFarmMatureAt = Infinity;
    this.nextRanchAt = 0;
    this.nextFriendAt = 0;
    this.nextDailyAt = 0;
    this.nextNightCategoryAt = 0;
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
      nextWakeReason: this.nextWakeReason,
      nextChecks: {
        farm: Number.isFinite(this.nextFarmAt) && this.nextFarmAt > 0 ? this.nextFarmAt : 0,
        ranch: Number.isFinite(this.nextRanchAt) && this.nextRanchAt > 0 ? this.nextRanchAt : 0,
        friend: Number.isFinite(this.nextFriendAt) && this.nextFriendAt > 0 ? this.nextFriendAt : 0,
      },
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
    this.resetModuleSchedules();
    this.tick();
  }

  stop() {
    this.running = false;
    this.state = 'STOPPED';
    this.nextWakeAt = 0;
    this.nextWakeReason = '';
    if (this.timer) clearTimeout(this.timer);
    this.client.close();
  }

  setPaused(flag) {
    this.paused = Boolean(flag);
    if (this.paused) {
      if (this.timer) clearTimeout(this.timer);
      this.state = 'PAUSED';
      this.nextWakeAt = 0;
      this.nextWakeReason = '';
      this.log('已手动暂停挂机（保持长连接心跳，停止农场操作）');
    } else {
      this.log('已恢复挂机，准备执行巡检');
      this.resetModuleSchedules();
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
    this.log('收到手动巡检指令，立即执行全模块巡检');
    this.resetModuleSchedules();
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
    this.initialRunDone = false;
    this.resetModuleSchedules();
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

    let earliestMatureMs = Infinity;
    const now = Date.now();
    for (const land of lands) {
      if (land.matureAtMs > now && land.matureAtMs < earliestMatureMs) {
        earliestMatureMs = land.matureAtMs;
      }
    }
    this.nextFarmMatureAt = earliestMatureMs;

    return { lands, opCount, earliestMatureMs };
  }

  pickNextDaytimeWake(now) {
    const candidates = [];

    const farmIsMature = Number.isFinite(this.nextFarmMatureAt) && this.nextFarmAt <= this.nextFarmMatureAt + 15_000;
    candidates.push({
      at: this.nextFarmAt || now + 90_000,
      reason: farmIsMature ? '农田成熟' : '农田巡查',
    });

    if (this.ranch.isUnlocked() && (CONFIG.farm.autoRanch || CONFIG.farm.stealFriendRanch)) {
      const ranchIsMature =
        Number.isFinite(this.ranch.nextActionAtMs) && this.nextRanchAt <= this.ranch.nextActionAtMs + 15_000;
      candidates.push({
        at: this.nextRanchAt || now + 180_000,
        reason: ranchIsMature ? '牧场成熟' : '牧场巡查',
      });
    }

    if (CONFIG.farm.autoAcceptFriends || CONFIG.farm.helpFriends || CONFIG.farm.stealFriends) {
      candidates.push({
        at: this.nextFriendAt || now + 120_000,
        reason: '好友巡查',
      });
    }

    candidates.push({
      at: this.nextDailyAt || now + 300_000,
      reason: '日常/活动',
    });

    candidates.sort((a, b) => a.at - b.at);
    const chosen = candidates[0];
    return {
      waitMs: Math.max(15_000, chosen.at - now),
      reason: chosen.reason,
    };
  }

  async tick() {
    if (!this.running || this.paused) return;

    if (this.guard.circuitOpen) {
      this.state = 'CIRCUIT_OPEN';
      this.nextWakeAt = 0;
      this.nextWakeReason = '';
      this.log('当前处于熔断状态，等待热更新 code...', 'WARN');
      return;
    }

    const sleepMs = this.guard.getSleepWindowRemainingMs();
    if (sleepMs > 0) {
      this.state = 'NIGHT_SLEEP';
      this.log(`进入夜间休眠（保持长连接心跳，停止操作），约 ${Math.round(sleepMs / 60000)} 分钟后唤醒`);
      this.scheduleNext(sleepMs, '夜间休眠结束');
      return;
    }

    const isNight = this.guard.isNightWindow();
    if (isNight && this.nextNightCategoryAt > Date.now()) {
      this.state = 'SLEEPING';
      this.scheduleNext(Math.max(5_000, this.nextNightCategoryAt - Date.now()), '夜间轮转');
      return;
    }

    try {
      this.state = 'WORKING';
      this.nextWakeAt = 0;
      this.nextWakeReason = '';

      if (!this.client.isConnected()) {
        this.log('正在连接农场 WebSocket...');
        await this.client.connect();
      }

      if (!isNight) {
        // 白天：按模块独立到期时间调度（农田 1.5~2m 或作物成熟、牧场 3~4m 或动物成熟、好友 2~3m、日常 5m）
        this.nightCategoryIdx = 0;
        this.nextNightCategoryAt = 0;

        const now = Date.now();
        const beforeLogSeq = this.logSeq;
        let farmOpCount = 0;

        // 1. 自家农田（周期巡查杂草/虫害/浇水，或在作物成熟点精准唤醒收获）
        if (now >= this.nextFarmAt) {
          const { opCount, earliestMatureMs } = await this.runFarmCategory();
          farmOpCount = opCount;
          const afterFarm = Date.now();
          const pollAt = afterFarm + randBetween(90_000, 120_000);
          const matureAt =
            earliestMatureMs < Infinity
              ? Math.max(afterFarm + 15_000, earliestMatureMs + randBetween(5_000, 15_000))
              : Infinity;
          this.nextFarmAt = Math.min(pollAt, matureAt);
        }

        // 2. 日常 / 活动 / 宠物 / 旅行（各子模块自带每日或 10~30 分钟冷却，到期才发包）
        if (now >= this.nextDailyAt) {
          await this.daily.runRoutine();
          await this.qingmei.runRoutine();
          await this.pets.runRoutine();
          await this.travel.runRoutine();
          this.nextDailyAt = Date.now() + 5 * 60 * 1000;
        }

        // 3. 牧场（清理粑粑/蚊子、收获、培育所、集市、补草、喂罐头、好友牧场）
        if (this.ranch.isUnlocked() && (CONFIG.farm.autoRanch || CONFIG.farm.stealFriendRanch)) {
          if (now >= this.nextRanchAt) {
            await this.ranch.runRoutine(true);
            const afterRanch = Date.now();
            const pollAt = afterRanch + randBetween(180_000, 240_000);
            const matureAt =
              Number.isFinite(this.ranch.nextActionAtMs) && this.ranch.nextActionAtMs > afterRanch
                ? Math.max(afterRanch + 20_000, this.ranch.nextActionAtMs + randBetween(5_000, 15_000))
                : Infinity;
            this.nextRanchAt = Math.min(pollAt, matureAt);
          }
        } else {
          this.nextRanchAt = Infinity;
        }

        // 4. 好友农场（帮浇水/除草/除虫 + 偷成熟作物）
        if (CONFIG.farm.autoAcceptFriends || CONFIG.farm.helpFriends || CONFIG.farm.stealFriends) {
          if (now >= this.nextFriendAt) {
            await this.friends.runRoutine(true);
            this.nextFriendAt = Date.now() + randBetween(120_000, 180_000);
          }
        } else {
          this.nextFriendAt = Infinity;
        }

        this.guard.recordSuccess();
        this.lastRunAt = Date.now();

        const { waitMs, reason } = this.pickNextDaytimeWake(Date.now());
        this.state = 'SLEEPING';
        const wakeTimeStr = new Date(Date.now() + waitMs).toLocaleTimeString();

        if (!this.initialRunDone || farmOpCount > 0 || this.logSeq > beforeLogSeq) {
          this.initialRunDone = true;
          this.log(
            `本轮巡查完成（${this.lastLandCount} 块地${farmOpCount > 0 ? `，田间操作 ${farmOpCount} 次` : ''}），下次唤醒: ${wakeTimeStr}（${reason}）`
          );
        }
        this.scheduleNext(waitMs, reason);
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
        this.scheduleNext(delayMs, '夜间轮转');
        return;
      }

      // 夜间无待办时，最多 5 分钟后再次轮查（兼顾农田/牧场/好友）
      const delayMs = this.guard.getNightDelayMs();
      this.nextNightCategoryAt = 0;
      this.state = 'SLEEPING';
      this.scheduleNext(delayMs, '夜间低频巡查');
    } catch (err) {
      this.log(`作业异常: ${err.message}`, 'ERROR');
      if (this.guard.shouldTrip(err, this.client.isConnected())) {
        this.state = 'CIRCUIT_OPEN';
        this.nextWakeAt = 0;
        this.nextWakeReason = '';
        this.client.close();
        await this.notify(`【QQ农场熔断】请重新抓包更新 code。原因: ${err.message}`);
        return;
      }
      const backoff = this.guard.getBackoffMs();
      this.state = 'SLEEPING';
      this.log(`普通异常，${Math.round(backoff / 1000)} 秒后退避重试`, 'WARN');
      this.scheduleNext(backoff, '异常退避重试');
    }
  }

  scheduleNext(ms, reason = '') {
    if (this.timer) clearTimeout(this.timer);
    this.nextWakeAt = Date.now() + ms;
    this.nextWakeReason = reason;
    this.timer = setTimeout(() => this.tick(), ms);
  }
}
