import { CONFIG } from '../../config.js';
import { writeLog, getLogs } from '../logger.js';
import { DailyActions } from './dailyActions.js';
import { FriendActions } from './friendActions.js';
import { RanchActions } from './ranchActions.js';
import { RestaurantActions } from './restaurantActions.js';
import { PetActions } from './petActions.js';
import { TravelActions } from './travelActions.js';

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
    this.ranch = new RanchActions(client, guard, (m, lvl) => this.log(m, lvl));
    this.restaurant = new RestaurantActions(client, guard, (m, lvl) => this.log(m, lvl));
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

    // 多模块独立调度时间表（精准按成熟时间 + 服务端推送唤醒 + 低频兜底）
    this.nextFarmAt = 0;
    this.nextFarmMatureAt = Infinity;
    this.nextRanchAt = 0;
    this.nextRestaurantAt = 0;
    this.nextFriendAt = 0;
    this.nextFriendRanchAt = 0;
    this.nextFriendRestaurantAt = 0;
    this.nextDailyAt = 0;
    this.initialRunDone = false;
    this.lastFarmDoneAt = 0;
    this.lastRanchDoneAt = 0;
    this.lastPushWakeAt = 0;
    this.lastWakeLogAt = 0;
    this.lastFarmStatusLogAt = 0;
    this.lastFarmStatusKey = '';
    this.lastCodeRetry = { code: '', at: 0 };

    this.client.onKickout = (reason) => {
      this.guard.circuitOpen = true;
      this.state = 'CIRCUIT_OPEN';
      this.nextWakeAt = 0;
      this.nextWakeReason = '';
      if (this.timer) clearTimeout(this.timer);
      this.client.close();
      this.notify(`【QQ农场熔断】账号被踢下线，请重新抓包更新 code。原因: ${reason}`).catch(() => {});
    };

    // 对齐源站 worker-manager.ts shouldRetryWithStoredCode：
    // 在线阶段被外侧拆除（ws_close / 1006）时，3 秒内先用原 code 快速重连试一次（同一 code 10 分钟内最多 1 次）；
    // 心跳判死（heartbeat_timeout）或重试仍失败才直接熔断告警，避免像之前休眠 6~20 分钟后才重连必撞 400。
    this.client.onDisconnect = ({ source = 'ws_close', code, reason, wasOnline, diagnostics }) => {
      if (!this.running || this.paused || this.guard.circuitOpen || !wasOnline) return;
      const detail = `source=${source}, code=${code}${reason ? ` ${reason}` : ''} (${diagnostics})`;
      const currentCode = String(this.client.code || '');
      const canQuickRetry =
        source !== 'heartbeat_timeout' &&
        Number(code) !== 400 &&
        Boolean(currentCode) &&
        !(this.lastCodeRetry.code === currentCode && Date.now() - this.lastCodeRetry.at < 600_000);

      if (canQuickRetry) {
        this.lastCodeRetry = { code: currentCode, at: Date.now() };
        this.state = 'SLEEPING';
        this.log(`长连接被动断开（${detail}），稍后先用原 code 快速重连试一次`, 'WARN');
        this.scheduleNext(3000, '断线快速重连');
        return;
      }

      this.guard.circuitOpen = true;
      this.state = 'CIRCUIT_OPEN';
      this.nextWakeAt = 0;
      this.nextWakeReason = '';
      if (this.timer) clearTimeout(this.timer);
      this.log(`长连接断开（${detail}），进入熔断等待新 code`, 'WARN');
      this.notify(`【QQ农场断线】连接已断开，请重新抓包或等待 CodeHelper 同步新 code。原因: ${detail}`).catch(() => {});
    };

    // 对齐源站 worker.ts：收到服务端 PendingGiftCountNotify 推送后随机延迟 0.8~1.5 秒领取同气连枝礼包
    this.client.onDogSkillGiftPending = (count) => {
      if (!this.running || this.paused || this.guard.circuitOpen || !CONFIG.farm.autoPetCare) return;
      const delayMs = randBetween(800, 1500);
      setTimeout(() => {
        if (!this.running || this.paused || this.guard.circuitOpen || !this.client.isConnected()) return;
        this.pets.claimPendingSkillGifts(count, '服务端推送').catch(() => {});
      }, delayMs);
    };

    // 对齐源站 farm/scheduler.ts：收到自家土地变更推送时延迟唤醒农田检查（忽略自身刚操作完的回声推送）
    this.client.onLandsChanged = (lands) => {
      this.handlePushWake('farm', `土地变化(${lands.length}块)`);
    };
    this.client.onFarmSocialEventsChanged = (events) => {
      if (events.length > 0) this.handlePushWake('farm', `农场社交事件(${events.length}个)`);
    };
    this.client.onRanchFacilitiesChanged = () => {
      if (this.ranch.isUnlocked() && CONFIG.farm.autoRanch) {
        this.handlePushWake('ranch', '牧场设施变化');
      }
    };
    this.client.onRanchMarketStockReady = ({ id }) => {
      if (this.ranch.isUnlocked() && CONFIG.farm.autoRanch) {
        this.handlePushWake('ranch', `牧场资源到账(#${id})`);
      }
    };
    this.client.onIllustratedRewardRedDot = ({ normal, premium, ranch }) => {
      if (normal || premium) {
        this.daily.markIllustratedPending();
        if (CONFIG.farm.autoTask) {
          this.handlePushWake('daily', '农场图鉴奖励红点');
        }
      }
      if (ranch && this.ranch.isUnlocked() && CONFIG.farm.autoRanch) {
        this.ranch.markBookPending();
        this.handlePushWake('ranch', '牧场图鉴奖励红点');
      }
    };
    this.client.onRanchMarketVisitChanged = ({ present }) => {
      if (present && this.ranch.isUnlocked() && CONFIG.farm.autoRanch) {
        this.handlePushWake('ranch', '牧场集市到访');
      }
    };
    this.client.onFriendApplicationReceived = () => {
      if (!this.running || this.paused || this.guard.circuitOpen || !CONFIG.farm.autoAcceptFriends) return;
      const delayMs = randBetween(800, 1500);
      setTimeout(() => {
        if (!this.running || this.paused || this.guard.circuitOpen || !this.client.isConnected()) return;
        this.friends.acceptApplications().catch((e) => this.log(`实时同意好友申请失败: ${e.message}`, 'WARN'));
      }, delayMs);
    };
    this.client.onGlobalSceneUnlocked = (sceneIds) => {
      if (sceneIds.includes(2) && CONFIG.farm.autoRanch) {
        this.nextRanchAt = Date.now();
        this.handlePushWake('ranch', '牧场场景已解锁');
      }
      if (sceneIds.includes(3) && CONFIG.farm.autoRestaurant) {
        this.nextRestaurantAt = Date.now();
        this.log('[餐厅] 收到服务端推送：餐厅场景已解锁');
      }
    };
    this.client.onTaskInfoNotify = (taskInfo) => {
      if (!CONFIG.farm.autoTask || !taskInfo) return;
      const allTasks = [
        ...(taskInfo.tasks || []),
        ...(taskInfo.daily_tasks || []),
        ...(taskInfo.growth_tasks || []),
      ];
      const hasClaimableTask = allTasks.some(
        (t) => t && t.is_unlocked && !t.is_claimed && Number(t.total_progress || 0) > 0 && Number(t.progress || 0) >= Number(t.total_progress || 0)
      );
      const hasClaimableActive = (taskInfo.actives || []).some((a) =>
        (a?.rewards || []).some((r) => Number(r?.status) === 2)
      );
      if (hasClaimableTask || hasClaimableActive) {
        this.handlePushWake('daily', '任务/活跃度奖励可领');
      }
    };
  }

  handlePushWake(target, desc) {
    if (!this.running || this.paused || this.guard.circuitOpen || this.state !== 'SLEEPING') return;
    if (this.guard.isNightWindow()) return;
    const now = Date.now();
    // 过滤自身刚完成操作后 3 秒内服务端回推的同批变更，并做 2.5 秒防抖
    if (target === 'farm' && now - this.lastFarmDoneAt < 3000) return;
    if (target === 'ranch' && now - this.lastRanchDoneAt < 3000) return;
    if (now - this.lastPushWakeAt < 2500) return;
    this.lastPushWakeAt = now;

    if (target === 'farm') {
      const delayMs = randBetween(700, 1000);
      this.nextFarmAt = now;
      this.scheduleNext(delayMs, '土地推送');
    } else if (target === 'ranch') {
      const delayMs = randBetween(1000, 1600);
      this.nextRanchAt = now;
      this.scheduleNext(delayMs, '牧场推送');
    } else if (target === 'daily') {
      const delayMs = randBetween(1000, 1600);
      this.nextDailyAt = now;
      this.scheduleNext(delayMs, '日常推送');
    }
  }

  log(msg, level = 'INFO') {
    this.logSeq++;
    writeLog(msg, level);
  }

  resetModuleSchedules() {
    this.nextFarmAt = 0;
    this.nextFarmMatureAt = Infinity;
    this.nextRanchAt = 0;
    this.nextRestaurantAt = 0;
    this.nextFriendAt = 0;
    this.nextFriendRanchAt = 0;
    this.nextFriendRestaurantAt = 0;
    this.nextDailyAt = 0;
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
        restaurant: Number.isFinite(this.nextRestaurantAt) && this.nextRestaurantAt > 0 ? this.nextRestaurantAt : 0,
        friend: Number.isFinite(this.nextFriendAt) && this.nextFriendAt > 0 ? this.nextFriendAt : 0,
        friendRanch: Number.isFinite(this.nextFriendRanchAt) && this.nextFriendRanchAt > 0 ? this.nextFriendRanchAt : 0,
        friendRestaurant: Number.isFinite(this.nextFriendRestaurantAt) && this.nextFriendRestaurantAt > 0 ? this.nextFriendRestaurantAt : 0,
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
    this.lastCodeRetry = { code: '', at: 0 };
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
    const socialEventIds = CONFIG.farm.skipOwnSocialCleanup
      ? []
      : (allLands.socialEvents || []).map((e) => Number(e.item_id || 0)).filter((n) => n > 0);
    let lands = allLands.filter((l) => l.unlocked && !l.isOccupiedSlave);
    let landLevelMap = new Map(allLands.map((l) => [l.id, l.level]));
    this.lastLandCount = allLands.filter((l) => l.unlocked).length;
    let opCount = 0;
    let mutated = false;

    if (CONFIG.farm.autoUnlockUpgradeLand) {
      for (const l of allLands) {
        if (!l.unlocked && l.couldUnlock) {
          await this.guard.waitAction();
          const ok = await this.actions.unlockLand(l.id).then(() => true).catch(() => false);
          if (ok) {
            opCount++;
            mutated = true;
          }
        } else if (l.unlocked && l.couldUpgrade) {
          await this.guard.waitAction();
          const ok = await this.actions.upgradeLand(l.id).then(() => true).catch(() => false);
          if (ok) {
            opCount++;
            mutated = true;
          }
        }
      }
    }

    // 1. 批量收获成熟地块（对齐源站 farm/api.ts：优先数组批量发包，失败时退回逐块）
    const matureLands = CONFIG.farm.autoHarvest ? lands.filter((l) => l.isMature) : [];
    const harvestedIds = [];
    const harvestReplies = [];
    if (matureLands.length > 0) {
      await this.guard.waitAction();
      try {
        const rep = await this.actions.harvest(matureLands.map((l) => l.id));
        if (rep) harvestReplies.push(rep);
        for (const l of matureLands) {
          l.isMature = false;
          harvestedIds.push(l.id);
        }
        opCount += matureLands.length;
        mutated = true;
      } catch {
        for (const l of matureLands) {
          await this.guard.waitAction();
          try {
            const rep = await this.actions.harvest(l.id);
            if (rep) harvestReplies.push(rep);
            l.isMature = false;
            harvestedIds.push(l.id);
            opCount++;
            mutated = true;
          } catch (e) {
            this.log(`[农田] 收获跳过: ${e.message}`, 'WARN');
          }
        }
      }
    }

    // 收获后立即卖果，确保后续买种子时金币已入账（对齐源站 farmHarvested -> sellAllFruits）
    if (harvestedIds.length > 0 && CONFIG.farm.autoSell) {
      await this.daily.sellAllFruits().catch((e) => this.log(`收获后出售失败: ${e.message}`, 'WARN'));
    }

    // 对齐源站 resolveRemovableHarvestedLands：区分多季继续生长与真正枯萎，绝不误铲多季作物
    const postHarvest = harvestedIds.length > 0
      ? await this.actions.classifyHarvestedLands(harvestedIds, harvestReplies)
      : { removable: [], growing: [] };
    const removableSet = new Set(postHarvest.removable);
    for (const l of lands) {
      if (removableSet.has(l.id)) l.isWithered = true;
    }

    // 2. 批量铲除枯萎地块
    const witheredLands = CONFIG.farm.autoClear ? lands.filter((l) => l.isWithered) : [];
    if (witheredLands.length > 0) {
      await this.guard.waitAction();
      try {
        await this.actions.clear(witheredLands.map((l) => l.id));
        for (const l of witheredLands) {
          l.isWithered = false;
          l.isEmpty = true;
        }
        opCount += witheredLands.length;
        mutated = true;
      } catch {
        for (const l of witheredLands) {
          await this.guard.waitAction();
          try {
            await this.actions.clear(l.id);
            l.isWithered = false;
            l.isEmpty = true;
            opCount++;
            mutated = true;
          } catch (e) {
            this.log(`[农田] 铲除跳过: ${e.message}`, 'WARN');
          }
        }
      }
    }

    // 3. 连续种植空地（优先背包种子 + 支持 2x2 布局 + 按土质筛选 + 失败自动跳过下一颗）+ 一键批量施普通肥
    const emptyLands = CONFIG.farm.autoPlant ? lands.filter((l) => l.isEmpty) : [];
    const plantedIds = [];
    if (emptyLands.length > 0) {
      const plantRes = await this.actions.plantEmptyLands(
        emptyLands.map((l) => l.id),
        () => this.guard.waitAction(),
        (m, lvl) => this.log(m, lvl),
        landLevelMap
      );
      if (plantRes.plantedIds.length > 0) {
        plantedIds.push(...plantRes.plantedIds);
        opCount += plantRes.opCount;
        mutated = true;
      }
    }

    if (CONFIG.farm.autoFertilize) {
      const fertTargets = this.actions.filterLandIdsByFertilizerTypes(
        [
          ...plantedIds,
          ...postHarvest.growing,
          ...lands.filter((l) => l.canNormalFertilize).map((l) => l.id),
        ],
        landLevelMap
      );
      if (fertTargets.length > 0) {
        await this.guard.waitAction();
        const fertTypes = await this.actions.fertilize(fertTargets).catch((e) => {
          this.log(`[农田] 批量施肥跳过: ${e.message}`, 'WARN');
          return 0;
        });
        if (fertTypes > 0) {
          opCount += fertTargets.length * fertTypes;
          mutated = true;
        }
      }
    }

    // 4. 批量浇水 / 除草 / 除虫 / 清理青蛙等社交道具
    if (CONFIG.farm.autoCare) {
      const waterIds = lands.filter((l) => l.needsWater).map((l) => l.id);
      const weedIds = lands.filter((l) => l.needsWeed).map((l) => l.id);
      const insectIds = lands.filter((l) => l.needsInsect).map((l) => l.id);
      const fallbackLandId = lands.find((l) => !l.isEmpty)?.id || 0;
      const hasSocialWork = socialEventIds.length > 0 && (weedIds.length > 0 || insectIds.length > 0 || fallbackLandId > 0);
      if (waterIds.length > 0 || weedIds.length > 0 || insectIds.length > 0 || hasSocialWork) {
        await this.guard.waitAction();
        const careOps = await this.actions
          .careBatch(waterIds, weedIds, insectIds, socialEventIds, fallbackLandId)
          .catch((e) => {
            this.log(`[农田] 批量照料跳过: ${e.message}`, 'WARN');
            return 0;
          });
        if (careOps > 0) {
          opCount += careOps;
          mutated = true;
        }
      }
    }

    if (mutated) {
      await this.guard.waitAction();
      allLands = await this.actions.fetchLands();
      lands = allLands.filter((l) => l.unlocked && !l.isOccupiedSlave);
      landLevelMap = new Map(allLands.map((l) => [l.id, l.level]));
      this.lastLandCount = allLands.filter((l) => l.unlocked).length;
    }

    // 5. smart 模式一键批量有机催熟：催熟后立刻补收/卖果/铲除/重种，并对新种与多季地块一次性批量补普通肥
    if (CONFIG.farm.autoFertilize && String(CONFIG.farm.fertilizerMode || 'smart').toLowerCase() === 'smart') {
      const fastIds = this.actions.filterLandIdsByFertilizerTypes(this.actions.getFastMatureLandIds(lands), landLevelMap);
      if (fastIds.length > 0) {
        const organicCount = await this.actions.fertilizeOrganicLoop(fastIds).catch((e) => {
          this.log(`[农田] 智能有机催熟跳过: ${e.message}`, 'WARN');
          return 0;
        });
        if (organicCount > 0) {
          opCount += organicCount;
          await this.guard.waitAction();
          allLands = await this.actions.fetchLands();
          lands = allLands.filter((l) => l.unlocked && !l.isOccupiedSlave);
          landLevelMap = new Map(allLands.map((l) => [l.id, l.level]));
          this.lastLandCount = allLands.filter((l) => l.unlocked).length;

          const newlyMature = CONFIG.farm.autoHarvest ? lands.filter((l) => l.isMature) : [];
          if (newlyMature.length > 0) {
            const postIds = [];
            const postReplies = [];
            await this.guard.waitAction();
            try {
              const rep = await this.actions.harvest(newlyMature.map((l) => l.id));
              if (rep) postReplies.push(rep);
              for (const l of newlyMature) postIds.push(l.id);
              opCount += newlyMature.length;
            } catch {
              for (const l of newlyMature) {
                await this.guard.waitAction();
                try {
                  const rep = await this.actions.harvest(l.id);
                  if (rep) postReplies.push(rep);
                  postIds.push(l.id);
                  opCount += 1;
                } catch {}
              }
            }
            if (postIds.length > 0) {
              if (CONFIG.farm.autoSell) {
                await this.daily.sellAllFruits().catch((e) => this.log(`催熟收获后出售失败: ${e.message}`, 'WARN'));
              }
              const postClass = await this.actions.classifyHarvestedLands(postIds, postReplies);
              let replantedIds = [];
              if (CONFIG.farm.autoClear && postClass.removable.length > 0) {
                await this.guard.waitAction();
                const cleared = await this.actions.clear(postClass.removable).then(() => true).catch(() => false);
                if (cleared) {
                  opCount += postClass.removable.length;
                  if (CONFIG.farm.autoPlant) {
                    const replantRes = await this.actions.plantEmptyLands(
                      postClass.removable,
                      () => this.guard.waitAction(),
                      (m, lvl) => this.log(m, lvl),
                      landLevelMap
                    );
                    replantedIds = replantRes.plantedIds;
                    opCount += replantRes.opCount;
                  }
                }
              }
              const postNormalTargets = this.actions.filterLandIdsByFertilizerTypes(
                [...replantedIds, ...postClass.growing],
                landLevelMap
              );
              if (postNormalTargets.length > 0) {
                await this.guard.waitAction();
                const fertTypes = await this.actions.fertilizeNormalOnly(postNormalTargets).catch(() => 0);
                if (fertTypes > 0) {
                  opCount += postNormalTargets.length * fertTypes;
                }
              }
              await this.guard.waitAction();
              allLands = await this.actions.fetchLands();
              lands = allLands.filter((l) => l.unlocked && !l.isOccupiedSlave);
              this.lastLandCount = allLands.filter((l) => l.unlocked).length;
            }
          }
        }
      }
    }

    let earliestMatureMs = Infinity;
    const now = Date.now();
    for (const land of lands) {
      if (land.matureAtMs > now && land.matureAtMs < earliestMatureMs) {
        earliestMatureMs = land.matureAtMs;
      }
    }
    this.nextFarmMatureAt = earliestMatureMs;
    if (opCount > 0) {
      this.log('[农田] 批量处理完了');
    }
    const farmLevel = Number(this.client.userInfo?.level || 0);
    const farmGold = Number(this.client.userInfo?.gold || 0);
    const unlockedLands = this.lastLandCount;
    const emptyLandCount = lands.filter((l) => l.isEmpty).length;
    const farmStatusKey = `${farmLevel}:${unlockedLands}:${emptyLandCount}`;
    if (farmStatusKey !== this.lastFarmStatusKey || Date.now() - this.lastFarmStatusLogAt >= 30 * 60_000) {
      this.log(`[农田] 状态: Lv.${farmLevel} | 金币 ${farmGold} | 地块 ${unlockedLands} | 空地 ${emptyLandCount}`);
      this.lastFarmStatusKey = farmStatusKey;
      this.lastFarmStatusLogAt = Date.now();
    }

    return { lands, opCount, earliestMatureMs };
  }

  pickNextDaytimeWake(now) {
    const candidates = [];

    const smartSec = Number(CONFIG.farm.fertilizerSmartSeconds || 300);
    const farmIsSmart =
      String(CONFIG.farm.fertilizerMode || 'smart').toLowerCase() === 'smart' &&
      Number.isFinite(this.nextFarmMatureAt) &&
      this.nextFarmAt < this.nextFarmMatureAt &&
      this.nextFarmMatureAt - this.nextFarmAt <= smartSec * 1000 + 15_000;
    const farmIsMature =
      Number.isFinite(this.nextFarmMatureAt) &&
      Math.abs(this.nextFarmAt - this.nextFarmMatureAt) <= 20_000;
    candidates.push({
      at: this.nextFarmAt || now + 90_000,
      reason: farmIsSmart ? '农田催熟' : farmIsMature ? '农田成熟' : '农田巡查',
    });

    if (this.ranch.isUnlocked() && CONFIG.farm.autoRanch) {
      const ranchIsMature =
        Number.isFinite(this.ranch.nextActionAtMs) &&
        Math.abs(this.nextRanchAt - this.ranch.nextActionAtMs) <= 20_000;
      const ranchReason = this.ranch.yielded
        ? '牧场续跑'
        : ranchIsMature
          ? '牧场成熟'
          : '牧场巡查';
      candidates.push({
        at: this.nextRanchAt || now + 60_000,
        reason: ranchReason,
      });
    }

    if (this.restaurant.isUnlocked() && CONFIG.farm.autoRestaurant) {
      candidates.push({
        at: this.nextRestaurantAt || now + 60_000,
        reason: '餐厅巡查',
      });
    }

    if (CONFIG.farm.autoAcceptFriends || CONFIG.farm.helpFriends || CONFIG.farm.stealFriends) {
      candidates.push({
        at: this.nextFriendAt || now + 120_000,
        reason: '好友农场',
      });
    }

    if (this.ranch.isUnlocked() && CONFIG.farm.stealFriendRanch) {
      candidates.push({
        at: this.nextFriendRanchAt || now + 300_000,
        reason: '好友牧场',
      });
    }

    if (this.restaurant.isUnlocked() && CONFIG.farm.visitFriendRestaurant) {
      candidates.push({
        at: this.nextFriendRestaurantAt || now + 300_000,
        reason: '好友餐厅',
      });
    }

    candidates.push({
      at: this.nextDailyAt || now + 300_000,
      reason: '日常/活动',
    });

    candidates.sort((a, b) => a.at - b.at);
    const chosen = candidates[0];
    return {
      waitMs: Math.max(10_000, chosen.at - now),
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

    try {
      this.state = 'WORKING';
      this.nextWakeAt = 0;
      this.nextWakeReason = '';

      if (!this.client.isConnected()) {
        await this.client.connect();
      } else if (typeof this.client.isGatewayHealthy === 'function' && !this.client.isGatewayHealthy()) {
        // 对齐源站 worker.ts isGatewayHealthyForBusiness：心跳漏拍或有旧包卡住时让路给心跳/ACE
        this.state = 'SLEEPING';
        this.log('网关当前繁忙或心跳异常，本轮业务退避让路给心跳与 ACE', 'WARN');
        this.scheduleNext(15_000, '网关退避');
        return;
      }

      // 夜间时段（如 1:00~7:00）集中把所有模块一口气处理完，然后低频休眠 20~30 分钟再唤醒；
      // 白天按模块独立到期时间调度（农田 1.5~2m 或成熟点、牧场 3~4m 或成熟点、好友 2~3m、日常 5m）
      const now = Date.now();
      const isNight = this.guard.isNightWindow();
      const beforeLogSeq = this.logSeq;
      let farmOpCount = 0;
      let ranAnyCategory = false;

      // 1. 自家农田（精准按最早成熟/催熟时间唤醒 + 服务端 LandsNotify/FarmSocialEventsNotify 实时推送 + 15~20m 低频兜底）
      if (isNight || now >= this.nextFarmAt) {
        const { opCount, earliestMatureMs } = await this.runFarmCategory();
        farmOpCount = opCount;
        ranAnyCategory = true;
        const afterFarm = Date.now();
        this.lastFarmDoneAt = afterFarm;
        const pollAt = afterFarm + randBetween(15 * 60_000, 20 * 60_000);
        const matureAt =
          earliestMatureMs < Infinity
            ? Math.max(afterFarm + 15_000, earliestMatureMs + randBetween(5_000, 15_000))
            : Infinity;
        const smartLeadMs = Math.max(0, Number(CONFIG.farm.fertilizerSmartSeconds || 300) - 10) * 1000;
        const smartAt =
          CONFIG.farm.autoFertilize &&
          String(CONFIG.farm.fertilizerMode || 'smart').toLowerCase() === 'smart' &&
          !this.actions.isFertilizerEmpty(1012) &&
          earliestMatureMs < Infinity &&
          smartLeadMs > 0 &&
          earliestMatureMs - smartLeadMs > afterFarm + 15_000
            ? earliestMatureMs - smartLeadMs
            : Infinity;
        this.nextFarmAt = Math.min(pollAt, matureAt, smartAt);
      }

      // 2. 自家牧场（按最早成熟时间 + 服务端推送 + 5 分钟兜底巡查）
      if (this.ranch.isUnlocked() && CONFIG.farm.autoRanch) {
        if (isNight || now >= this.nextRanchAt) {
          if (ranAnyCategory) await this.guard.waitCategoryGap();
          await this.ranch.runRoutine(true, { farmDeadline: isNight ? 0 : this.nextFarmAt });
          ranAnyCategory = true;
          const afterRanch = Date.now();
          this.lastRanchDoneAt = afterRanch;
          if (this.ranch.yielded) {
            this.nextRanchAt = afterRanch + 20_000;
            this.log('[牧场] 本轮时间片已达上限，稍后继续剩余步骤');
          } else {
            const checkMinutes = Math.max(1, Number(CONFIG.farm.ranchCheckMinutes || 5));
            const pollAt = afterRanch + checkMinutes * 60_000 + randBetween(0, 15_000);
            const matureAt = Number.isFinite(this.ranch.nextActionAtMs)
              ? Math.max(afterRanch + 20_000, this.ranch.nextActionAtMs + randBetween(3_000, 10_000))
              : Infinity;
            this.nextRanchAt = Math.max(afterRanch + 20_000, Math.min(pollAt, matureAt));
          }
        }
      } else {
        this.nextRanchAt = Infinity;
      }

      // 2.5 自家 QQ 餐厅（场景 3，按配置秒级间隔独立巡查，繁忙时暂停 30 秒，结束后自动切回农场场景 1）
      if (this.restaurant.isUnlocked() && CONFIG.farm.autoRestaurant) {
        if (isNight || now >= this.nextRestaurantAt) {
          if (ranAnyCategory) await this.guard.waitCategoryGap();
          await this.restaurant.runRoutine();
          ranAnyCategory = true;
          const afterRst = Date.now();
          if (this.restaurant.isBusyPaused()) {
            this.nextRestaurantAt = Math.max(this.restaurant.busyUntil, afterRst + 30_000);
          } else {
            const rawSec = Number(CONFIG.farm.restaurantCheckSeconds);
            const rstMs = Number.isFinite(rawSec) && rawSec > 0
              ? Math.max(10, Math.min(300, rawSec)) * 1000
              : Math.max(1, Math.min(60, Number(CONFIG.farm.restaurantCheckMinutes || 5))) * 60_000;
            this.nextRestaurantAt = afterRst + rstMs + randBetween(0, Math.min(10_000, Math.floor(rstMs * 0.15)));
          }
        }
      } else {
        this.nextRestaurantAt = Infinity;
      }

      // 3. 日常 / 活动 / 宠物 / 旅行（各子模块自带每日或 10~30 分钟冷却，15 分钟统一巡检一次）
      if (isNight || now >= this.nextDailyAt) {
        if (ranAnyCategory) await this.guard.waitCategoryGap();
        await this.daily.runRoutine();
        await this.guard.waitCategoryGap();
        await this.pets.runRoutine();
        await this.guard.waitCategoryGap();
        await this.travel.runRoutine();
        ranAnyCategory = true;
        this.nextDailyAt = Date.now() + 15 * 60 * 1000;
      }

      // 4. 好友农场（纯摘要精准筛选，单轮最多 8 家，5~8 分钟独立轮询）
      if (CONFIG.farm.autoAcceptFriends || CONFIG.farm.helpFriends || CONFIG.farm.stealFriends) {
        if (isNight || now >= this.nextFriendAt) {
          if (ranAnyCategory) await this.guard.waitCategoryGap();
          const friendRes = await this.friends.runRoutine(true);
          if (friendRes?.totalSteal > 0 && CONFIG.farm.autoSell) {
            await this.daily.sellAllFruits().catch((e) => this.log(`偷菜后出售失败: ${e.message}`, 'WARN'));
          }
          ranAnyCategory = true;
          this.nextFriendAt = Date.now() + randBetween(5 * 60_000, 8 * 60_000);
        }
      } else {
        this.nextFriendAt = Infinity;
      }

      // 5. 好友牧场（独立轮询，纯摘要精准筛选最多 8 家，仅在农田到达成熟/催熟时间点时让路）
      if (this.ranch.isUnlocked() && CONFIG.farm.stealFriendRanch) {
        if (isNight || now >= this.nextFriendRanchAt) {
          if (ranAnyCategory) await this.guard.waitCategoryGap();
          await this.ranch.runFriendRanchRoutine(true, { farmDeadline: isNight ? 0 : this.nextFarmAt });
          ranAnyCategory = true;
          const checkMinutes = Math.max(1, Number(CONFIG.farm.ranchCheckMinutes || 5));
          this.nextFriendRanchAt = Date.now() + checkMinutes * 60_000 + randBetween(0, 30_000);
        }
      } else {
        this.nextFriendRanchAt = Infinity;
      }

      // 6. 好友餐厅（独立轮询：偷师、蹭饭、帮清理垃圾，按摘要精准筛选并顺序轮转）
      if (this.restaurant.isUnlocked() && CONFIG.farm.visitFriendRestaurant) {
        if (isNight || now >= this.nextFriendRestaurantAt) {
          if (ranAnyCategory) await this.guard.waitCategoryGap();
          await this.restaurant.runFriendRestaurantRoutine();
          ranAnyCategory = true;
          const afterFr = Date.now();
          if (this.restaurant.isBusyPaused()) {
            this.nextFriendRestaurantAt = Math.max(this.restaurant.busyUntil, afterFr + 30_000);
          } else {
            const frMinutes = Math.max(1, Math.min(60, Number(CONFIG.farm.friendRestaurantCheckMinutes || 5)));
            this.nextFriendRestaurantAt = afterFr + frMinutes * 60_000 + randBetween(0, 30_000);
          }
        }
      } else {
        this.nextFriendRestaurantAt = Infinity;
      }

      this.guard.recordSuccess();
      this.lastRunAt = Date.now();

      let waitMs;
      let reason;
      if (this.guard.isNightWindow()) {
        waitMs = this.guard.getNightIntervalMs();
        reason = '夜间低频';
        const nextNightWakeAt = Date.now() + waitMs;
        this.nextFarmAt = nextNightWakeAt;
        if (Number.isFinite(this.nextRanchAt)) this.nextRanchAt = nextNightWakeAt;
        if (Number.isFinite(this.nextRestaurantAt)) this.nextRestaurantAt = nextNightWakeAt;
        if (Number.isFinite(this.nextFriendAt)) this.nextFriendAt = nextNightWakeAt;
        if (Number.isFinite(this.nextFriendRanchAt)) this.nextFriendRanchAt = nextNightWakeAt;
        if (Number.isFinite(this.nextFriendRestaurantAt)) this.nextFriendRestaurantAt = nextNightWakeAt;
        this.nextDailyAt = nextNightWakeAt;
      } else {
        ({ waitMs, reason } = this.pickNextDaytimeWake(Date.now()));
      }

      this.state = 'SLEEPING';
      const wakeTimeStr = new Date(Date.now() + waitMs).toLocaleTimeString();

      const nowDone = Date.now();
      if (!this.initialRunDone || isNight || nowDone - this.lastWakeLogAt >= 30 * 60_000) {
        this.initialRunDone = true;
        this.lastWakeLogAt = nowDone;
        this.log(
          `${isNight ? '[夜间低频] ' : ''}本轮巡查完成，等待下次唤醒（${reason}）`
        );
      }
      this.scheduleNext(waitMs, reason);
    } catch (err) {
      // 若本次异常是由运行中途断连触发，且 onDisconnect / onKickout 已接管状态（熔断或 3 秒快连），不再覆盖定时器
      if (this.guard.circuitOpen) {
        this.state = 'CIRCUIT_OPEN';
        return;
      }
      if (this.nextWakeReason === '断线快速重连') {
        return;
      }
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
      this.log('普通异常，稍后退避重试', 'WARN');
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
