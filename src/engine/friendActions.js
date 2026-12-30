import { CONFIG } from '../../config.js';
import { fetchFriends, recordKnownFriendGids } from './friendList.js';

const FRIEND_SVC = 'gamepb.friendpb.FriendService';
const VISIT_SVC = 'gamepb.visitpb.VisitService';
const PLANT_SVC = 'gamepb.plantpb.PlantService';
const PHASE_MATURE = 6;
const SCAN_INTERVAL_MS = 2 * 60 * 1000;
const FRIEND_INVALID_COOLDOWN_MS = 30 * 60 * 1000;
const HELP_LIMIT_OP_IDS = [10001, 10002, 10005, 10006, 10007];
const PROTECT_DOG_ID = 90021;

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function toMs(ts) {
  const n = Number(ts || 0);
  if (!n) return 0;
  return n > 1e12 ? n : n * 1000;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export class FriendActions {
  constructor(client, guard, logFn = (m) => console.log(m)) {
    this.client = client;
    this.guard = guard;
    this.log = logFn;
    this.lastRunAt = 0;
    this.lastResetDate = todayKey();
    this.operationLimits = new Map();
    this.friendDogMap = new Map();
    this.friendCooldownUntil = new Map();
    this.canGetHelpExp = true;
    this.nextFriendIndex = 0;
  }

  checkDailyReset() {
    const today = todayKey();
    if (this.lastResetDate !== today) {
      const wasDisabled = !this.canGetHelpExp;
      this.operationLimits.clear();
      this.friendDogMap.clear();
      this.canGetHelpExp = true;
      this.lastResetDate = today;
      if (wasDisabled) {
        this.log('[好友农场] 跨日重置，已自动恢复好友帮扶');
      }
    }
  }

  recordFriendDog(gid, enterReply) {
    const numGid = Number(gid || 0);
    if (numGid <= 0 || !enterReply) return;
    const dogInfo = enterReply.brief_dog_info ?? enterReply.briefDogInfo;
    const dogId = Math.max(0, Number(dogInfo?.dog_id ?? dogInfo?.dogId ?? 0));
    this.friendDogMap.set(numGid, dogId);
  }

  hasProtectDog(gid) {
    return this.friendDogMap.get(Number(gid || 0)) === PROTECT_DOG_ID;
  }

  hasAnyProtectDog() {
    for (const dogId of this.friendDogMap.values()) {
      if (dogId === PROTECT_DOG_ID) return true;
    }
    return false;
  }

  updateOperationLimits(limits) {
    if (!Array.isArray(limits) || limits.length === 0) return;
    this.checkDailyReset();
    for (const limit of limits) {
      const id = Number(limit?.id || 0);
      if (id <= 0) continue;
      const data = {
        dayTimes: Number(limit.day_times || 0),
        dayTimesLimit: Number(limit.day_times_lt || 0),
        dayExpTimes: Number(limit.day_exp_times || 0),
        dayExpTimesLimit: Number(limit.day_ex_times_lt || 0),
      };
      this.operationLimits.set(id, data);
    }
    if (this.canGetHelpExp) {
      const helpLimits = HELP_LIMIT_OP_IDS.map((id) => this.operationLimits.get(id)).filter(Boolean);
      if (
        helpLimits.length > 0 &&
        helpLimits.every((l) => l.dayExpTimesLimit > 0 && l.dayExpTimes >= l.dayExpTimesLimit)
      ) {
        this.markHelpExpLimitReached();
      }
    }
  }

  markHelpExpLimitReached() {
    if (!this.canGetHelpExp) return;
    this.canGetHelpExp = false;
    this.log('[好友农场] 今日帮扶经验已达上限，停止普通好友纯帮扶进门（已确认养护主犬的好友仍继续帮扶刷礼包，跨日全量恢复）');
  }

  async checkExpGainAfterHelp(beforeExp) {
    if (!this.canGetHelpExp) return;
    if (beforeExp <= 0) return;
    await sleep(200);
    const afterExp = Number(this.client.userInfo?.exp || 0);
    if (afterExp > 0 && afterExp <= beforeExp) {
      this.markHelpExpLimitReached();
    }
  }

  isHelpAllowed() {
    return this.canGetHelpExp;
  }

  isHelpAllowedForFriend(gid, enterReply = null) {
    if (this.isHelpAllowed()) return true;
    if (enterReply) {
      const dogInfo = enterReply.brief_dog_info ?? enterReply.briefDogInfo;
      if (Number(dogInfo?.dog_id ?? dogInfo?.dogId ?? 0) === PROTECT_DOG_ID) return true;
    }
    return this.hasProtectDog(gid);
  }

  async runRoutine(force = false) {
    if (!force && Date.now() - this.lastRunAt < SCAN_INTERVAL_MS) {
      return { visited: 0, totalHelp: 0, totalSteal: 0 };
    }
    this.lastRunAt = Date.now();
    this.checkDailyReset();

    await this.acceptApplications().catch((e) => this.log(`处理好友申请失败: ${e.message}`, 'WARN'));

    const allFriends = await fetchFriends(this.client, 1, this.log).catch((e) => {
      this.log(`获取好友列表失败: ${e.message}`, 'WARN');
      return [];
    });
    if (!allFriends.length) return { visited: 0, totalHelp: 0, totalSteal: 0 };

    const now = Date.now();
    const eligibleFriends = allFriends.filter((f) => {
      const gid = Number(f?.gid || 0);
      if (gid <= 0) return false;
      const until = this.friendCooldownUntil.get(gid) || 0;
      if (until > now) return false;
      if (until > 0) this.friendCooldownUntil.delete(gid);
      return true;
    });
    if (!eligibleFriends.length) return { visited: 0, totalHelp: 0, totalSteal: 0 };

    // 优先利用好友摘要只访问有可偷/可帮扶的好友（帮扶经验满后过滤普通纯帮扶，但保留已确认养护主犬的好友）
    const hasPlantSummary = eligibleFriends.some((f) => Boolean(f.plant));
    const candidates = hasPlantSummary
      ? eligibleFriends
          .map((f) => {
            const p = f.plant;
            if (!p) return null;
            const canSteal = Number(p.steal_plant_num || 0) > 0;
            const canHelp =
              this.isHelpAllowedForFriend(f.gid) &&
              (Number(p.dry_num || 0) > 0 || Number(p.weed_num || 0) > 0 || Number(p.insect_num || 0) > 0);
            return canSteal || canHelp ? { friend: f, canSteal, canHelp } : null;
          })
          .filter(Boolean)
      : eligibleFriends.map((f) => ({
          friend: f,
          canSteal: true,
          canHelp: this.isHelpAllowedForFriend(f.gid),
        }));

    if (!candidates.length) return { visited: 0, totalHelp: 0, totalSteal: 0 };

    // 按 GID 稳定排序并顺序轮转，优先偷菜再帮扶，单轮最多拜访 friendFarmMaxPerRound（默认 8）家
    candidates.sort((a, b) => Number(a.friend.gid || 0) - Number(b.friend.gid || 0));
    const len = candidates.length;
    const start = ((this.nextFriendIndex % len) + len) % len;
    const rotated = [...candidates.slice(start), ...candidates.slice(0, start)];
    rotated.sort((a, b) => (b.canSteal ? 1 : 0) - (a.canSteal ? 1 : 0));

    const maxPerRound = Math.max(1, Number(CONFIG.farm.friendFarmMaxPerRound || 8));
    const batch = rotated.slice(0, maxPerRound);
    this.nextFriendIndex = (start + batch.length) % len;

    let visited = 0;
    let totalHelp = 0;
    let totalSteal = 0;

    for (const item of batch) {
      if (!item.canSteal && !this.isHelpAllowedForFriend(item.friend.gid)) continue;
      const gid = Number(item.friend.gid);
      const res = await this.visitOneFriend(gid);
      visited++;
      totalHelp += res.helpCount;
      totalSteal += res.stealCount;
    }

    if (totalHelp > 0 || totalSteal > 0) {
      this.log('[好友农场] 巡查完');
    }
    return { visited, totalHelp, totalSteal };
  }

  async visitOneFriend(gid) {
    const nowMs = this.client.getServerTimeMs ? this.client.getServerTimeMs() : Date.now();
    let helpCount = 0;
    let stealCount = 0;
    let enteredHost = false;

    await this.guard.waitAction();
    try {
      const enter = await this.client.call(VISIT_SVC, 'Enter', { host_gid: gid, reason: 2 });
      enteredHost = true;
      this.recordFriendDog(gid, enter);
      const lands = enter?.lands || [];
      const slaveIds = new Set();
      for (const l of lands) {
        const lid = Number(l?.id || 0);
        const masterId = Number(l?.master_land_id || 0);
        if (masterId > 0 && masterId !== lid) slaveIds.add(lid);
        for (const sid of l?.slave_land_ids || []) {
          const s = Number(sid || 0);
          if (s > 0 && s !== lid) slaveIds.add(s);
        }
      }
      const waterIds = [];
      const farmIds = [];
      const stealIds = [];
      const helpAllowed = this.isHelpAllowedForFriend(gid, enter);

      for (const l of lands) {
        if (!l?.unlocked || !l?.plant || Number(l.plant.id || 0) === 0) continue;
        const id = Number(l.id);
        if (slaveIds.has(id)) continue;
        const plant = l.plant;
        const phases = plant.phases || [];
        let currentPhase = 0;
        let hasDry = false;
        let hasWeed = false;
        let hasInsect = false;

        for (const p of phases) {
          const beginMs = toMs(p.begin_time);
          if (beginMs > 0 && beginMs <= nowMs) {
            currentPhase = p.phase;
            if (toMs(p.dry_time) > 0 && toMs(p.dry_time) <= nowMs) hasDry = true;
            if (toMs(p.weeds_time) > 0 && toMs(p.weeds_time) <= nowMs) hasWeed = true;
            if (toMs(p.insect_time) > 0 && toMs(p.insect_time) <= nowMs) hasInsect = true;
          }
        }

        if (helpAllowed) {
          if (Number(plant.dry_num || 0) > 0 || hasDry) waterIds.push(id);
          if (
            (plant.weed_owners?.length || 0) > 0 ||
            (plant.insect_owners?.length || 0) > 0 ||
            hasWeed ||
            hasInsect
          ) {
            farmIds.push(id);
          }
        }
        if (currentPhase === PHASE_MATURE && plant.stealable) {
          stealIds.push(id);
        }
      }

      if (waterIds.length > 0 && this.isHelpAllowedForFriend(gid, enter)) {
        await this.guard.waitAction();
        const beforeExp = Number(this.client.userInfo?.exp || 0);
        const waterReply = await this.client
          .call(PLANT_SVC, 'WaterLand', { land_ids: waterIds, host_gid: gid })
          .catch(() => null);
        if (waterReply) {
          this.updateOperationLimits(waterReply.operation_limits);
          await this.checkExpGainAfterHelp(beforeExp);
          helpCount += waterIds.length;
        }
      }
      if (farmIds.length > 0 && this.isHelpAllowedForFriend(gid, enter)) {
        await this.guard.waitAction();
        const beforeExp = Number(this.client.userInfo?.exp || 0);
        const farmReply = await this.client
          .call(PLANT_SVC, 'Farming', { land_ids: farmIds, host_gid: gid, field_3: 0, field_4: 2 })
          .catch(() => null);
        if (farmReply) {
          this.updateOperationLimits(farmReply.operation_limits);
          const results = Array.isArray(farmReply?.results) ? farmReply.results : [];
          if (results.length > 0) {
            await this.checkExpGainAfterHelp(beforeExp);
          }
          const dogGiftCount = results.reduce((sum, r) => {
            return Number(r?.reward?.id || 0) === 101351
              ? sum + Math.max(0, Number(r?.reward?.count || 0))
              : sum;
          }, 0);
          if (dogGiftCount > 0) {
            this.log('[好友农场] 帮扶触发护主犬「同气连枝」，获得礼包');
          }
          helpCount += farmIds.length;
        }
      }
      if (stealIds.length > 0) {
        await this.guard.waitAction();
        try {
          const stealReply = await this.client.call(PLANT_SVC, 'Harvest', {
            land_ids: stealIds,
            host_gid: gid,
            is_all: false,
          });
          if (stealReply) {
            this.updateOperationLimits(stealReply.operation_limits);
            stealCount += stealIds.length;
          }
        } catch {
          // 批量偷菜因个别地块被摘走(如 1001040)整包失败时，降级逐块偷取
          if (stealIds.length > 1) {
            for (const landId of stealIds) {
              await this.guard.waitAction();
              const singleReply = await this.client
                .call(PLANT_SVC, 'Harvest', { land_ids: [landId], host_gid: gid, is_all: false })
                .catch(() => null);
              if (singleReply) {
                this.updateOperationLimits(singleReply.operation_limits);
                stealCount += 1;
              }
            }
          }
        }
      }
    } catch (e) {
      const msg = String(e?.message || '');
      if (/1002002|非好友|不是好友|无权限|访问受限/i.test(msg)) {
        this.friendCooldownUntil.set(gid, Date.now() + FRIEND_INVALID_COOLDOWN_MS);
      }
    } finally {
      if (enteredHost && (!this.client.isConnected || this.client.isConnected())) {
        await this.client.call(VISIT_SVC, 'Leave', { host_gid: gid }, 5000).catch(() => {});
      }
    }
    return { helpCount, stealCount };
  }

  async acceptApplications() {
    const rep = await this.client.call(FRIEND_SVC, 'GetApplications', {});
    const apps = rep?.applications || [];
    const gids = apps.map((a) => Number(a.gid || 0)).filter((n) => n > 0);
    if (gids.length === 0) return;
    await this.guard.waitAction();
    await this.client.call(FRIEND_SVC, 'AcceptFriends', { friend_gids: gids });
    recordKnownFriendGids(gids, Number(this.client.gid || 0), this.log, '好友申请');
    this.log('[好友农场] 已自动同意好友申请');
  }
}
