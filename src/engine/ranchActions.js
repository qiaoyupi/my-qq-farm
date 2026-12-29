import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../../config.js';
import { fetchFriends } from './friendList.js';

const ANIMAL_SVC = 'gamepb.animalpb.AnimalService';
const RANCH_SVC = 'gamepb.animalpb.RanchService';
const RANCH_LAB_SVC = 'gamepb.ranchlabpb.RanchLabService';
const RANCH_DECOR_SVC = 'gamepb.ranchdecorpb.RanchDecorService';
const HOMESTEAD_SVC = 'gamepb.homesteadpb.HomesteadService';
const FEED_SVC = 'gamepb.homesteadpb.FeedMachineService';
const ITEM_SVC = 'gamepb.itempb.ItemService';
const SHOP_SVC = 'gamepb.shoppb.ShopService';
const MALL_SVC = 'gamepb.mallpb.MallService';
const SHARE_SVC = 'gamepb.sharepb.ShareService';
const ILLUSTRATED_SVC = 'gamepb.illustratedpb.IllustratedService';
const TASK_SVC = 'gamepb.taskpb.TaskService';
const VISIT_SVC = 'gamepb.visitpb.VisitService';

const FRIEND_INVALID_COOLDOWN_MS = 30 * 60 * 1000;
const BOOK_CHECK_INTERVAL_MS = 5 * 60 * 1000;
const RANCH_NEAR_HARVEST_MS = 10 * 60 * 1000;
const PATROL_SLICE_MS = 5000;
const LAB_FACILITY_ID = 8001001;
const LAB_REQUIRED_LEVEL = 26;
const LAB_PINE_CONE_COST = 1000;
const RANCH_BENEFIT_GOODS_ID = 2013;
const RANCH_SHARE_ID = 102;
const RANCH_SHARE_DOC_ID = 2101;
const DECOR_LIMIT = 3;
const RANCH_MARKET_SHOP_ID = 7;
const POOP_ITEM_ID = 7002; // 牧场粑粑（集市兑换有机化肥）
const SHINE_GIFT_ITEM_ID = 300001; // 闪耀礼包
const PINE_CONE_ITEM_ID = 1008; // 松果（优先动物培育所，余量在集市优先兑折扣有机化肥，再兑牧场金券 1007，绝不直接卖出）
const RANCH_VOUCHER_ITEM_ID = 1007; // 牧场金券
const POOP_EXCHANGE_REWARDS = [80012, 80011]; // 优先 4 小时有机化肥，其次 1 小时有机化肥
const PINE_CONE_FERTILIZER_REWARDS = [80013, 80012, 80011]; // 8h > 4h > 1h 折扣有机化肥

const NORMAL_CAN_SECS = new Map([
  [80021, 3600],
  [80022, 14400],
  [80023, 28800],
  [80024, 43200],
]);
const ORGANIC_CAN_SECS = new Map([
  [80031, 3600],
  [80032, 14400],
  [80033, 28800],
  [80034, 43200],
]);

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function normalizeTimeMs(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 100_000_000_000 ? n * 1000 : n;
}

function loadAnimalTables() {
  const animalMap = new Map();
  const cubMap = new Map();
  try {
    const animalPath = path.resolve(process.cwd(), 'data', 'MCAnimalConfig.json');
    const mutationPath = path.resolve(process.cwd(), 'data', 'MCAnimalMutation.json');
    const animals = fs.existsSync(animalPath) ? JSON.parse(fs.readFileSync(animalPath, 'utf-8')) : [];
    const mutations = fs.existsSync(mutationPath) ? JSON.parse(fs.readFileSync(mutationPath, 'utf-8')) : [];

    for (const row of animals) {
      const husbandryType = row.husbandry_type === '窝' ? 1 : 2;
      const entry = {
        id: Number(row.id),
        name: row.name || `动物#${row.id}`,
        husbandryType,
        cubItemId: Number(row.cub_item_id || 0),
        shineItemId: Number(row.shine_item_id || 0),
        infantSec: Number(row.infant_sec || 0),
        growSec: Number(row.grow_sec || 0),
        productRoundSec: Number(row.product_round_sec || 0),
        matureSec: Number(row.mature_sec || 0),
      };
      animalMap.set(entry.id, entry);
      if (entry.cubItemId > 0) {
        cubMap.set(entry.cubItemId, { ...entry, giantCubItemId: 0, shineCubItemId: 0 });
      }
      if (entry.shineItemId > 0) {
        cubMap.set(entry.shineItemId, { ...entry, giantCubItemId: 0, shineCubItemId: entry.shineItemId });
      }
    }

    for (const m of mutations) {
      const base = animalMap.get(Number(m.animal_id));
      const giantId = Number(m.giant_cub_item_id || 0);
      if (base && giantId > 0) {
        cubMap.set(giantId, { ...base, giantCubItemId: giantId, shineCubItemId: 0 });
      }
    }
  } catch {
    // 配置缺失时不影响其他牧场功能
  }
  let labAnimals = [];
  let ranchLevels = [];
  const ranchItemTypeMap = new Map();
  const facilityMap = new Map();
  try {
    const labPath = path.resolve(process.cwd(), 'data', 'MCLabConfig.json');
    const levelPath = path.resolve(process.cwd(), 'data', 'BigFarmLevel.json');
    const itemPath = path.resolve(process.cwd(), 'data', 'MCItemInfo.json');
    const facilityPath = path.resolve(process.cwd(), 'data', 'MCFacilityConfig.json');
    if (fs.existsSync(labPath)) labAnimals = JSON.parse(fs.readFileSync(labPath, 'utf-8'));
    if (fs.existsSync(levelPath)) ranchLevels = JSON.parse(fs.readFileSync(levelPath, 'utf-8'));
    if (fs.existsSync(itemPath)) {
      const items = JSON.parse(fs.readFileSync(itemPath, 'utf-8'));
      for (const row of items) {
        const id = Number(row?.id || 0);
        const type = Number(row?.type || 0);
        if (id > 0 && type > 0) ranchItemTypeMap.set(id, type);
      }
    }
    if (fs.existsSync(facilityPath)) {
      const facs = JSON.parse(fs.readFileSync(facilityPath, 'utf-8'));
      for (const row of facs) {
        const id = Number(row?.facility_id || 0);
        if (id > 0) facilityMap.set(id, row);
      }
    }
  } catch {}
  return { animalMap, cubMap, labAnimals, ranchLevels, ranchItemTypeMap, facilityMap };
}

const { animalMap, cubMap, labAnimals, ranchLevels, ranchItemTypeMap, facilityMap } = loadAnimalTables();

export function matchesFeedStage(animal, strategy, nowMs) {
  const mode = String(strategy || 'all').toLowerCase();
  if (mode === 'none' || mode === 'off') return false;
  if (mode === 'all') return true;
  if (mode === 'near_harvest') {
    if (Number(animal?.stage || 0) !== 4) return false;
    const matureAt = normalizeTimeMs(animal?.mature_ready_at_ms);
    const remain = matureAt - nowMs;
    return remain > 0 && remain <= RANCH_NEAR_HARVEST_MS;
  }
  if (mode === 'longest') {
    const cfg = animalMap.get(Number(animal?.animal_id || 0));
    if (!cfg) return true;
    const durations = [0, cfg.infantSec, cfg.growSec, cfg.productRoundSec, cfg.matureSec];
    const stage = Number(animal?.stage || 0);
    const maxDur = Math.max(...durations);
    return stage >= 1 && stage <= 4 && durations[stage] > 0 && durations[stage] === maxDur;
  }
  return true;
}

function getBagItemCount(bag, itemId) {
  const all = [...(bag?.physical_items || []), ...(bag?.virtual_items || [])];
  return all
    .filter((it) => Number(it?.id || 0) === Number(itemId))
    .reduce((sum, it) => sum + Number(it?.count || 0), 0);
}

function getRanchLevel(bag) {
  const exp = getBagItemCount(bag, 1102);
  let level = 1;
  for (const row of ranchLevels) {
    if (Number(row.exp || 0) <= exp) {
      level = Number(row.level || level);
    }
  }
  return level;
}

export class RanchActions {
  constructor(client, guard, logFn = (m, lvl) => console.log(m)) {
    this.client = client;
    this.guard = guard;
    this.log = logFn;
    this.lastRunAt = 0;
    this.lastStatusLogAt = 0;
    this.lastStatusKey = '';
    this.lastFriendRanchAt = 0;
    this.lastBookCheckAt = 0;
    this.nextActionAtMs = Infinity;
    this.lastCycleChanged = false;
    this.nextFriendIndex = 0;
    this.completedPhases = new Set();
    this.yielded = false;
    this.lastOrganicBucketSecs = 0;
    this.canBucketFullAt = new Map();
    this.doneDates = new Map();
    this.friendCooldownUntil = new Map();
  }

  isDoneToday(key) {
    return this.doneDates.get(key) === todayKey();
  }

  markDoneToday(key) {
    this.doneDates.set(key, todayKey());
  }

  markBookPending() {
    this.lastBookCheckAt = 0;
  }

  resetCycle() {
    this.completedPhases.clear();
    this.yielded = false;
  }

  isUnlocked() {
    return Array.isArray(this.client.unlockedSceneIds) && this.client.unlockedSceneIds.includes(2);
  }

  async refreshFacilities(fallback) {
    const refreshed = await this.client.call(HOMESTEAD_SVC, 'AllCells', {}).catch(() => null);
    return refreshed?.facilities || fallback;
  }

  // 对齐源站 ranch/state.ts + automation.ts：纳入全部 4 个阶段到期时间、生产中到期、升级到期、有机罐头成熟前 10 分钟窗口以及当下已可收获/可生产状态
  updateNextActionAt(facilities, hasOrganicBucket = this.lastOrganicBucketSecs > 0) {
    const nowMs = this.client.getServerTimeMs ? this.client.getServerTimeMs() : Date.now();
    const organicNearHarvest =
      String(CONFIG.farm.ranchFeedOrganicStage || 'near_harvest').toLowerCase() === 'near_harvest' &&
      Boolean(hasOrganicBucket);
    let earliest = Infinity;
    let immediateReady = false;

    for (const f of facilities || []) {
      if (Number(f?.state) !== 1) continue;
      const upgEnd = normalizeTimeMs(f?.upgrade_end_time);
      if (Number(f?.upgrade_state || 0) > 0) {
        if (Number(f?.upgrade_state) === 2 || (upgEnd > 0 && upgEnd <= nowMs)) {
          immediateReady = true;
        } else if (upgEnd > nowMs && upgEnd < earliest) {
          earliest = upgEnd;
        }
      }
      for (const s of f?.ranch?.shelves || []) {
        if (s?.can_collect) immediateReady = true;
      }
      for (const a of f?.ranch?.animals || []) {
        if (a?.can_harvest || a?.can_deliver) immediateReady = true;
        const matureAt = normalizeTimeMs(a?.mature_ready_at_ms);
        const stageTimes = [
          normalizeTimeMs(a?.infant_ready_at_ms),
          normalizeTimeMs(a?.grow_ready_at_ms),
          normalizeTimeMs(a?.produce_ready_at_ms),
          matureAt,
          normalizeTimeMs(a?.delivering_until_ms),
        ];
        if (organicNearHarvest && Number(a?.stage || 0) === 4 && a?.can_feed && matureAt > nowMs) {
          stageTimes.push(Math.max(nowMs + 1000, matureAt - RANCH_NEAR_HARVEST_MS));
        }
        for (const t of stageTimes) {
          if (t > nowMs && t < earliest) earliest = t;
        }
      }
    }

    if (immediateReady) {
      this.nextActionAtMs = Date.now();
      return;
    }
    this.nextActionAtMs =
      Number.isFinite(earliest) && this.client.serverTimeToLocalMs
        ? this.client.serverTimeToLocalMs(earliest)
        : earliest;
  }

  async runRoutine(force = false, opts = {}) {
    if (!this.isUnlocked()) return;
    const now = Date.now();
    const checkMs = Math.max(1, Number(CONFIG.farm.ranchCheckMinutes || 5)) * 60 * 1000;
    const resuming = this.yielded;
    const shouldRunOwn =
      resuming || force || now >= this.nextActionAtMs || now - this.lastRunAt >= checkMs;
    if (!shouldRunOwn) return;

    if (!resuming) {
      this.completedPhases.clear();
    }
    this.yielded = false;
    this.lastCycleChanged = false;
    const sliceMs = Number(opts?.sliceMs || PATROL_SLICE_MS);
    const farmDeadline = Number(opts?.farmDeadline || 0);
    const sliceStart = Date.now();
    const shouldYield = () => {
      const t = Date.now();
      if (sliceMs > 0 && t - sliceStart >= sliceMs) return true;
      if (farmDeadline > 0 && t >= farmDeadline) return true;
      return false;
    };

    let entered = false;
    let ownOps = 0;
    try {
      const sceneReply = await this.client.switchScene(2);
      entered = true;

      this.lastRunAt = now;
      ownOps = await this.runOwnRanch(sceneReply, shouldYield);
      if (ownOps > 0) {
        this.lastCycleChanged = true;
        this.log('[牧场] 已处理');
      }
      if (this.yielded) return ownOps;

      this.completedPhases.clear();
    } catch (e) {
      this.log(`[牧场] 巡查异常: ${e.message}`, 'WARN');
    } finally {
      if (entered && this.client.isConnected()) {
        // 务必切回农场主场景 (1)
        await this.client.switchScene(1).catch((e) => {
          this.log(`[牧场] 切回农场场景失败: ${e.message}`, 'WARN');
        });
      }
    }
    return ownOps;
  }

  async runFriendRanchRoutine(force = false, opts = {}) {
    if (!this.isUnlocked()) return false;
    const now = Date.now();
    const checkMs = Math.max(1, Number(CONFIG.farm.ranchCheckMinutes || 5)) * 60 * 1000;
    if (!force && now - this.lastFriendRanchAt < checkMs) return false;

    // 好友牧场独立执行，不再受 5 秒硬时间片截断，仅在自家农田到达成熟/催熟时间点时让路
    const farmDeadline = Number(opts?.farmDeadline || 0);
    const shouldYield = () => farmDeadline > 0 && Date.now() >= farmDeadline;

    let entered = false;
    let changed = false;
    try {
      await this.client.switchScene(2);
      entered = true;
      this.lastFriendRanchAt = now;
      changed = await this.stealFriendsRanch(shouldYield);
    } catch (e) {
      this.log(`[好友牧场] 巡查异常: ${e.message}`, 'WARN');
    } finally {
      if (entered && this.client.isConnected()) {
        await this.client.switchScene(1).catch((e) => {
          this.log(`[好友牧场] 切回农场场景失败: ${e.message}`, 'WARN');
        });
      }
    }
    return changed;
  }

  async runOwnRanch(sceneReply, shouldYield = () => false) {
    let cells = null;
    if (sceneReply?.big_farm_scene_ext_data?.length) {
      const SceneData = this.client.tryLookup('gamepb.ranchpb.SceneData');
      if (SceneData) {
        cells = SceneData.decode(sceneReply.big_farm_scene_ext_data)?.homestead_cells || null;
      }
    }
    if (!cells) {
      cells = await this.client.call(HOMESTEAD_SVC, 'AllCells', {});
    }

    let facilities = cells?.facilities || [];
    let ops = 0;
    let phasesRan = 0;
    const checkYield = () => {
      if (phasesRan > 0 && shouldYield()) {
        this.yielded = true;
        this.updateNextActionAt(facilities);
        return true;
      }
      return false;
    };

    // 阶段 1：清理污物 + 收获 + 触发生产
    if (!this.completedPhases.has('clean_harvest')) {
      const dirtyRanchIds = facilities
        .filter((f) => f.ranch && (f.ranch.hazards?.length || 0) > 0)
        .map((f) => Number(f.instance_id));
      if (dirtyRanchIds.length > 0) {
        await this.guard.waitAction();
        const ok = await this.client
          .call(RANCH_SVC, 'CleanAllRanch', {
            host_gid: this.client.gid || 0,
            ranch_inst_ids: dirtyRanchIds,
          })
          .then(() => true)
          .catch(() => false);
        if (ok) {
          ops += dirtyRanchIds.length;
        }
      }

      const hasHarvestable = facilities.some(
        (f) =>
          f.ranch &&
          ((f.ranch.animals || []).some((a) => a.can_harvest) ||
            (f.ranch.shelves || []).some((s) => s.can_collect))
      );
      if (hasHarvestable) {
        await this.guard.waitAction();
        const ok = await this.client
          .call(ANIMAL_SVC, 'HarvestRanch', { op: 1 })
          .then(() => true)
          .catch(() => false);
        if (ok) {
          ops += 1;
          const refreshed = await this.client.call(HOMESTEAD_SVC, 'AllCells', {}).catch(() => null);
          if (refreshed?.facilities) {
            facilities = refreshed.facilities;
          }
        }
      }

      const hasProducible = facilities.some(
        (f) => f.ranch && (f.ranch.animals || []).some((a) => a.can_deliver)
      );
      if (hasProducible) {
        await this.guard.waitAction();
        const ok = await this.client
          .call(ANIMAL_SVC, 'TriggerProduce', {
            host_gid: this.client.gid || 0,
            targets: [],
          })
          .then(() => true)
          .catch(() => false);
        if (ok) {
          ops += 1;
          facilities = await this.refreshFacilities(facilities);
        }
      }
      this.completedPhases.add('clean_harvest');
      phasesRan += 1;
      if (checkYield()) return ops;
    }

    // 阶段 2：激活新窝/棚 + 升级收尾 + 每日福利与分享
    if (!this.completedPhases.has('facilities_welfare')) {
      const facOps = await this.activateShedsAndCompleteUpgrades(facilities);
      if (facOps > 0) {
        ops += facOps;
        const refreshed = await this.client.call(HOMESTEAD_SVC, 'AllCells', {}).catch(() => null);
        if (refreshed?.facilities) {
          facilities = refreshed.facilities;
        }
      }
      if (!this.isDoneToday('ranch_benefit')) {
        ops += await this.claimDailyBenefit();
      }
      if (!this.isDoneToday('ranch_share')) {
        ops += await this.claimDailyShare();
      }
      this.completedPhases.add('facilities_welfare');
      phasesRan += 1;
      if (checkYield()) return ops;
    }

    const fetchRanchBag = () =>
      this.client
        .call(
          ITEM_SVC,
          'GetBag',
          { global_scene_id: 2 },
          10000,
          {
            reqType: 'gamepb.ranchpb.GetBagRequest',
            respType: 'gamepb.ranchpb.GetBagReply',
          }
        )
        .catch(() => null);

    let activeBag = null;
    const needBag =
      !this.completedPhases.has('sell_lab_market') ||
      !this.completedPhases.has('decor_breed_cans_grass');
    if (needBag) {
      activeBag = await fetchRanchBag();
    }

    // 阶段 3：出售产物 + 建筑升级 + 动物培育所 + 集市粑粑换有机肥
    if (!this.completedPhases.has('sell_lab_market')) {
      if (activeBag) {
        const sold = await this.sellRanchProducts(activeBag);
        if (sold > 0) {
          ops += sold;
          const freshBag = await fetchRanchBag();
          if (freshBag) activeBag = freshBag;
        }
        const upgOps = await this.upgradeEligibleBuildings(facilities, activeBag);
        if (upgOps > 0) {
          ops += upgOps;
          facilities = await this.refreshFacilities(facilities);
          const freshBag = await fetchRanchBag();
          if (freshBag) activeBag = freshBag;
        }
        const labOps = await this.runAnimalLab(facilities, activeBag);
        if (labOps > 0) {
          ops += labOps;
          const freshBag = await fetchRanchBag();
          if (freshBag) activeBag = freshBag;
        }
        ops += await this.exchangeInRanchMarket(activeBag);
      }
      this.completedPhases.add('sell_lab_market');
      phasesRan += 1;
      if (checkYield()) return ops;
    }

    // 阶段 4：装扮 + 补养 + 喂罐头（含喂后补收补产）+ 补牧草
    if (!this.completedPhases.has('decor_breed_cans_grass')) {
      const decorOps = await this.runDecor();
      if (decorOps > 0) {
        ops += decorOps;
        const freshBag = await fetchRanchBag();
        if (freshBag) activeBag = freshBag;
      }
      if (activeBag) {
        ops += await this.openShineGifts(activeBag);
      }

      if (activeBag) {
        const breedOps = await this.breedEmptyPens(facilities, activeBag);
        if (breedOps > 0) {
          ops += breedOps;
          const refreshed = await this.client.call(HOMESTEAD_SVC, 'AllCells', {}).catch(() => null);
          if (refreshed?.facilities) {
            facilities = refreshed.facilities;
          }
        }
      }

      if (activeBag) {
        const feedOps = await this.fillAndFeedCans(facilities, activeBag);
        if (feedOps > 0) {
          ops += feedOps;
          facilities = await this.refreshFacilities(facilities);
          const postFeedHarvestable = facilities.some(
            (f) =>
              f.ranch &&
              ((f.ranch.animals || []).some((a) => a.can_harvest) ||
                (f.ranch.shelves || []).some((s) => s.can_collect))
          );
          if (postFeedHarvestable) {
            await this.guard.waitAction();
            const ok = await this.client
              .call(ANIMAL_SVC, 'HarvestRanch', { op: 1 })
              .then(() => true)
              .catch(() => false);
            if (ok) {
              ops += 1;
              facilities = await this.refreshFacilities(facilities);
            }
          }
          const postFeedProducible = facilities.some(
            (f) => f.ranch && (f.ranch.animals || []).some((a) => a.can_deliver)
          );
          if (postFeedProducible) {
            await this.guard.waitAction();
            const ok = await this.client
              .call(ANIMAL_SVC, 'TriggerProduce', {
                host_gid: this.client.gid || 0,
                targets: [],
              })
              .then(() => true)
              .catch(() => false);
            if (ok) {
              ops += 1;
              facilities = await this.refreshFacilities(facilities);
            }
          }
        }
      }

      if (activeBag) {
        const physicalItems = activeBag.physical_items || [];
        const grassItem = physicalItems.find((it) => Number(it.id) === 7001 && !it.is_locked);
        let grassAvail = Number(grassItem?.count || 0);

        const feedMachines = facilities.filter(
          (f) =>
            f.module_type === 8 &&
            f.state === 1 &&
            f.feed_machine &&
            Number(f.capacity || 0) > 0 &&
            Number(f.feed_machine.feed_count || 0) <= Number(f.capacity || 0) / 2
        );
        const totalGrassRoom = feedMachines.reduce(
          (sum, f) => sum + Math.max(0, Number(f.capacity || 0) - Number(f.feed_machine.feed_count || 0)),
          0
        );

        if (totalGrassRoom > 0 && grassAvail < totalGrassRoom) {
          const deficit = totalGrassRoom - grassAvail;
          try {
            const allBagItems = [...(activeBag.virtual_items || []), ...physicalItems];
            const coinItem = allBagItems.find((it) => Number(it.id) === 1007);
            const ranchCoins = coinItem ? Number(coinItem.count || 0) : Infinity;
            const propShop = await this.client.call(SHOP_SVC, 'ShopInfo', { shop_id: 6 });
            const nowSec = this.client.getServerTimeSec ? this.client.getServerTimeSec() : Math.floor(Date.now() / 1000);
            const grassGood = (propShop?.goods_list || []).find(
              (g) =>
                g.unlocked &&
                Number(g.item_id) === 7001 &&
                Number(g.item_count || 1) === 1 &&
                (Number(g.limit_count || 0) === 0 || Number(g.bought_num || 0) < Number(g.limit_count))
            );
            if (grassGood) {
              const inDiscount =
                Number(grassGood.discount_start_time || 0) > 0 &&
                Number(grassGood.discount_start_time) <= nowSec &&
                nowSec < Number(grassGood.discount_end_time || 0);
              const unitPrice = Number(inDiscount ? grassGood.discount_price : grassGood.price) || 0;
              const limitLeft =
                Number(grassGood.limit_count || 0) > 0
                  ? Math.max(0, Number(grassGood.limit_count) - Number(grassGood.bought_num || 0))
                  : Infinity;
              const maxByCoin = unitPrice > 0 ? Math.floor(ranchCoins / unitPrice) : deficit;
              const buyNum = Math.min(deficit, limitLeft, maxByCoin);
              if (buyNum > 0) {
                await this.guard.waitAction();
                await this.client.call(SHOP_SVC, 'BuyGoods', {
                  goods_id: Number(grassGood.id),
                  num: buyNum,
                  price: unitPrice,
                });
                grassAvail += buyNum;
                ops += 1;
              }
            }
          } catch (e) {
            this.log(`[牧场] 自动购买牧草失败: ${e.message}`, 'WARN');
          }
        }

        if (grassAvail > 0) {
          for (const f of feedMachines) {
            const room = Math.max(0, Number(f.capacity || 0) - Number(f.feed_machine.feed_count || 0));
            const toAdd = Math.min(room, grassAvail);
            if (toAdd <= 0) continue;
            await this.guard.waitAction();
            const ok = await this.client
              .call(FEED_SVC, 'AddFeed', {
                instance_id: Number(f.instance_id),
                add_count: toAdd,
                use_gold: false,
              })
              .then(() => true)
              .catch(() => false);
            if (ok) {
              grassAvail -= toAdd;
              ops += 1;
            }
          }
        }
      }
      this.completedPhases.add('decor_breed_cans_grass');
      phasesRan += 1;
      if (checkYield()) return ops;
    }

    // 阶段 5：牧场图鉴奖励（5 分钟周期 + 红点推送即时触发）与牧场任务
    if (!this.completedPhases.has('book_tasks')) {
      if (Date.now() - this.lastBookCheckAt >= BOOK_CHECK_INTERVAL_MS) {
        this.lastBookCheckAt = Date.now();
        ops += await this.claimIllustratedRewards();
      }

      const taskReply = await this.client.call(TASK_SVC, 'TaskInfo', { global_scene_id: 2 }).catch(() => null);
      const ranchTasks = [
        ...(taskReply?.task_info?.tasks || []),
        ...(taskReply?.task_info?.daily_tasks || []),
        ...(taskReply?.task_info?.growth_tasks || []),
      ];
      const seen = new Set();
      for (const t of ranchTasks) {
        const id = Number(t?.id || 0);
        const total = Number(t?.total_progress || 0);
        const prog = Number(t?.progress || 0);
        if (id <= 0 || seen.has(id)) continue;
        seen.add(id);
        if (t.is_unlocked && !t.is_claimed && total > 0 && prog >= total) {
          await this.guard.waitAction();
          const ok = await this.client
            .call(TASK_SVC, 'ClaimTaskReward', { id, do_shared: Number(t.share_multiple || 0) > 1 })
            .then(() => true)
            .catch(() => false);
          if (ok) {
            ops += 1;
          }
        }
      }
      this.completedPhases.add('book_tasks');
      phasesRan += 1;
    }

    this.updateNextActionAt(facilities);
    return ops;
  }

  async activateShedsAndCompleteUpgrades(facilities) {
    let ops = 0;
    const nowMs = this.client.getServerTimeMs ? this.client.getServerTimeMs() : Date.now();

    for (const f of facilities) {
      const instId = Number(f.instance_id || 0);
      if (instId <= 0) continue;

      // 待激活的新窝/新棚（module_type=10 为培育所，由 runAnimalLab 单独检查等级后解锁）
      if (Number(f.state) === 3 && Number(f.module_type) !== 10) {
        await this.guard.waitAction();
        try {
          await this.client.call(HOMESTEAD_SVC, 'ActivateFacility', { instance_id: instId });
          ops += 1;
          this.log('[牧场] 已激活新设施');
        } catch (e) {
          this.log(`[牧场] 激活设施跳过: ${e.message}`, 'WARN');
        }
        continue;
      }

      // 已到期的建筑升级自动收尾
      const upgState = Number(f.upgrade_state || 0);
      const endMs = normalizeTimeMs(f.upgrade_end_time);
      if (Number(f.state) === 1 && upgState > 0 && (upgState === 2 || (endMs > 0 && endMs <= nowMs))) {
        await this.guard.waitAction();
        try {
          await this.client.call(HOMESTEAD_SVC, 'CompleteBuildingUpgrade', { inst_id: instId });
          ops += 1;
          this.log('[牧场] 已完成设施升级');
        } catch (e) {
          this.log(`[牧场] 完成升级跳过: ${e.message}`, 'WARN');
        }
      }
    }

    return ops;
  }

  async upgradeEligibleBuildings(facilities, bag) {
    if (facilityMap.size === 0) return 0;
    const ranchLevel = getRanchLevel(bag);
    let ranchCoins = getBagItemCount(bag, 1007);
    let ops = 0;

    // 仅自动升级窝(6)、棚(7)、牧草机(8)，严格仅消耗牧场币(1007)
    const candidates = (facilities || []).filter(
      (f) =>
        [6, 7, 8].includes(Number(f?.module_type || 0)) &&
        Number(f?.state) === 1 &&
        Number(f?.upgrade_state || 0) === 0 &&
        Number(f?.instance_id || 0) > 0
    );

    for (const f of candidates) {
      const instId = Number(f.instance_id);
      const current = facilityMap.get(Number(f.facility_id || 0));
      const nextId = Number(current?.next_facility_id || 0);
      const next = nextId > 0 ? facilityMap.get(nextId) : null;
      if (!next) continue;

      const cond = String(next.upgrade_conditions || '').trim();
      const levelMatch = /^RANCH_LEVEL:(\d+)$/.exec(cond);
      if (levelMatch && ranchLevel < Number(levelMatch[1])) continue;

      // 先按静态配置快速预检，避免明显买不起或非牧场币时多发 RPC
      const cfgCostStr = String(next.upgrade_cost || '').trim();
      if (cfgCostStr) {
        const parts = cfgCostStr.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
        let cfgValid = parts.length > 0;
        let cfgTotal = 0;
        for (const p of parts) {
          const [idStr, cntStr] = p.split(':');
          if (Number(idStr) !== 1007 || !(Number(cntStr) > 0)) {
            cfgValid = false;
            break;
          }
          cfgTotal += Number(cntStr);
        }
        if (!cfgValid || ranchCoins < cfgTotal) continue;
      }

      const detail = await this.client
        .call(HOMESTEAD_SVC, 'GetFacilityDetail', { instance_id: instId })
        .catch(() => null);
      const costs = Array.isArray(detail?.info?.upgrade_cost) ? detail.info.upgrade_cost : [];
      if (costs.length === 0) continue;
      if (!costs.every((c) => Number(c?.id) === 1007 && Number(c?.count || 0) > 0)) continue;
      const totalCost = costs.reduce((sum, c) => sum + Number(c.count || 0), 0);
      if (totalCost <= 0 || ranchCoins < totalCost) continue;

      await this.guard.waitAction();
      try {
        await this.client.call(HOMESTEAD_SVC, 'UpgradeBuilding', { inst_id: instId });
        ranchCoins = Math.max(0, ranchCoins - totalCost);
        ops += 1;
        const name = next.name || current?.name || '设施';
        this.log(`[牧场] 已发起建筑升级：${name}`);
      } catch (e) {
        this.log(`[牧场] 建筑升级跳过: ${e.message}`, 'WARN');
      }
    }

    return ops;
  }

  async claimDailyBenefit() {
    try {
      const reply = await this.client.call(MALL_SVC, 'GetMallListBySlotType', {
        slot_type: 6,
        is_manual_open: true,
        global_scene_id: 2,
      });
      const good = (reply?.goods_list || []).find((g) => Number(g?.goods_id) === RANCH_BENEFIT_GOODS_ID);
      if (!good) {
        this.markDoneToday('ranch_benefit');
        return 0;
      }
      const limit = good.purchase_limit;
      const alreadyBought =
        limit &&
        Number(limit.limit_type) === 1 &&
        Number(limit.limit_count) === 1 &&
        Number(limit.bought_count || 0) >= 1;
      if (alreadyBought) {
        this.markDoneToday('ranch_benefit');
        return 0;
      }
      const canClaim =
        good.is_free === true &&
        Number(good.price?.count || 0) === 0 &&
        Number(limit?.limit_type) === 1 &&
        Number(limit?.limit_count) === 1 &&
        good.is_available === true &&
        !good.is_owned &&
        !good.ad_only &&
        !good.share?.share_only &&
        (good.reward_items?.length || 0) > 0;
      if (!canClaim) return 0;

      await this.guard.waitAction();
      await this.client.call(MALL_SVC, 'Purchase', {
        goods_id: RANCH_BENEFIT_GOODS_ID,
        count: 1,
      });
      this.markDoneToday('ranch_benefit');
      return 1;
    } catch {
      return 0;
    }
  }

  async claimDailyShare() {
    try {
      await this.guard.waitAction();
      await this.client.call(
        SHARE_SVC,
        'ReportShare',
        { share_id: RANCH_SHARE_ID, doc_id: RANCH_SHARE_DOC_ID },
        10000,
        {
          reqType: 'gamepb.ranchpb.ReportShareRequest',
          respType: 'gamepb.ranchpb.ReportShareReply',
        }
      );
      await this.guard.waitAction();
      await this.client.call(
        SHARE_SVC,
        'ClaimShareReward',
        { share_id: RANCH_SHARE_ID },
        10000,
        {
          reqType: 'gamepb.ranchpb.ClaimShareRewardRequest',
          respType: 'gamepb.ranchpb.ClaimShareRewardReply',
        }
      );
      this.markDoneToday('ranch_share');
      return 1;
    } catch (e) {
      const msg = String(e?.message || '');
      // 仅非网络瞬时异常才标记今日完成，避免超时锁死一整天
      if (!/timeout|not connected|connection closed/i.test(msg)) {
        this.markDoneToday('ranch_share');
      }
      return 0;
    }
  }

  async sellRanchProducts(bag) {
    const toSell = (bag?.physical_items || [])
      .filter((it) => {
        const id = Number(it?.id || 0);
        const count = Number(it?.count || 0);
        if (id <= 0 || count <= 0 || it.is_locked) return false;
        if (id === PINE_CONE_ITEM_ID || id === POOP_ITEM_ID) return false;
        if ((it.show?.sell_cond?.length || 0) > 0) return false;
        const sells = it.show?.sells || [];
        if (sells.length === 0 || !sells.every((s) => Number(s?.id || 0) > 0 && Number(s?.count || 0) > 0)) {
          return false;
        }
        // 与源站一致：普通牧场产物 (type=106) 和普通成年动物 (type=107) 不带 item_detail.ranch_product，
        // 仅巨大/变异产物才带该字段，因此按 MCItemInfo 配置表类型 + ranch_product 兜底识别
        const itemType = ranchItemTypeMap.get(id);
        return itemType === 106 || itemType === 107 || Boolean(it.item_detail?.ranch_product);
      })
      .map((it) => {
        const payload = { id: Number(it.id), count: Number(it.count) };
        const uidStr = it.uid != null ? String(it.uid).trim() : '';
        if (uidStr && uidStr !== '0') payload.uid = uidStr;
        return payload;
      });
    if (toSell.length === 0) return 0;

    await this.guard.waitAction();
    try {
      await this.client.call(
        ITEM_SVC,
        'Sell',
        { items: toSell },
        10000,
        {
          reqType: 'gamepb.ranchpb.SellRequest',
          respType: 'gamepb.ranchpb.SellReply',
        }
      );
      return toSell.length;
    } catch {
      return 0;
    }
  }

  async runDecor() {
    let ops = 0;
    try {
      const reply = await this.client.call(RANCH_DECOR_SVC, 'GetRanchDecorPanel', { panel_type: 1 });
      const panels = Array.isArray(reply?.panels) ? reply.panels : [];
      const panel = panels.find((p) => Number(p?.panel_type) === 3) || panels[0];
      if (!panel) return 0;

      const entries = Array.isArray(panel.entries) ? panel.entries : [];
      const placed = entries.filter((e) => Number(e?.slot_index || 0) > 0);
      const available = entries
        .filter((e) => Number(e?.slot_index || 0) <= 0 && e?.item_uid != null && String(e.item_uid).trim() !== '' && String(e.item_uid).trim() !== '0')
        .map((e) => {
          const color = e?.data?.items?.[0]?.detail?.animals?.[0]?.shine?.color || {};
          return {
            uid: String(e.item_uid).trim(),
            itemId: Number(e.item_id || 0),
            tier: Number(color.tier || 0),
            score: Number(color.score || 0),
          };
        })
        .sort((a, b) => b.tier - a.tier || b.score - a.score || b.itemId - a.itemId);

      // 1) 空余装扮位自动摆放最高品质闪耀成体
      let remaining = Math.max(0, DECOR_LIMIT - placed.length);
      for (const cand of available) {
        if (remaining <= 0) break;
        await this.guard.waitAction();
        try {
          await this.client.call(RANCH_DECOR_SVC, 'PlaceDecor', {
            item_uid: cand.uid,
            panel_type: 1,
          });
          remaining -= 1;
          ops += 1;
          this.log('[牧场] 已摆放闪耀装扮');
        } catch {
          break;
        }
      }

      // 2) 领取已摆放装扮掉落的闪耀礼包
      for (const entry of placed) {
        const pending = Number(entry?.drop?.pending_count || 0);
        const slot = Number(entry?.slot_index || 0);
        if (pending <= 0 || slot <= 0) continue;
        await this.guard.waitAction();
        try {
          await this.client.call(RANCH_DECOR_SVC, 'ClaimDecorRewards', { slot_index: [slot] });
          ops += 1;
        } catch {}
      }
    } catch {
      // 尚未解锁装扮功能时静默跳过
    }
    return ops;
  }

  async openShineGifts(bag) {
    const gifts = (bag?.physical_items || []).filter(
      (it) => !it.is_locked && Number(it.id) === SHINE_GIFT_ITEM_ID && Number(it.count || 0) > 0
    );
    if (gifts.length === 0) return 0;

    let ops = 0;
    for (const it of gifts) {
      const count = Number(it.count || 0);
      await this.guard.waitAction();
      try {
        const itemPayload = { id: SHINE_GIFT_ITEM_ID, count };
        const uidStr = it.uid != null ? String(it.uid).trim() : '';
        if (uidStr && uidStr !== '0') itemPayload.uid = uidStr;
        await this.client.call(
          ITEM_SVC,
          'Use',
          {
            item: itemPayload,
          },
          10000,
          {
            reqType: 'gamepb.itempb.UseRequest',
            respType: 'gamepb.itempb.UseReply',
          }
        );
        ops += count;
      } catch (e) {
        this.log(`[牧场] 开启闪耀礼包跳过: ${e.message}`, 'WARN');
      }
    }
    return ops;
  }

  async fillAndFeedCans(facilities, bag) {
    let ops = 0;
    let normalBucketSecs = getBagItemCount(bag, 7003);
    let organicBucketSecs = getBagItemCount(bag, 7004);

    // 1) 把背包里未锁定的罐头道具自动充入对应罐头桶（带桶满跨轮记忆，避免反复空打 1003002）
    for (const it of bag.physical_items || []) {
      const id = Number(it?.id || 0);
      const count = Number(it?.count || 0);
      const uid = it?.uid != null ? String(it.uid).trim() : '';
      if (id <= 0 || count <= 0 || !uid || uid === '0' || it.is_locked) continue;
      const isNormal = NORMAL_CAN_SECS.has(id);
      const isOrganic = ORGANIC_CAN_SECS.has(id);
      if (!isNormal && !isOrganic) continue;

      const bucketId = isNormal ? 7003 : 7004;
      const bucketRemaining = isNormal ? normalBucketSecs : organicBucketSecs;
      const fullAt = this.canBucketFullAt.get(bucketId);
      if (fullAt !== undefined) {
        if (bucketRemaining >= fullAt) continue;
        this.canBucketFullAt.delete(bucketId);
      }

      await this.guard.waitAction();
      try {
        await this.client.call(
          ITEM_SVC,
          'Use',
          { item: { id, uid, count } },
          10000,
          {
            reqType: 'gamepb.ranchpb.UseRequest',
            respType: 'gamepb.ranchpb.UseReply',
          }
        );
        const addSecs = (isNormal ? NORMAL_CAN_SECS.get(id) : ORGANIC_CAN_SECS.get(id)) * count;
        if (isNormal) normalBucketSecs += addSecs;
        else organicBucketSecs += addSecs;
        ops += 1;
      } catch (e) {
        const msg = String(e?.message || '');
        if (/1003002|罐头容器已(?:达到上限|满)/.test(msg)) {
          this.canBucketFullAt.set(bucketId, bucketRemaining);
        }
      }
    }

    this.lastOrganicBucketSecs = organicBucketSecs;

    // 2) 收集当前可喂养的动物
    const feedable = [];
    for (const f of facilities) {
      if (Number(f.state) !== 1 || !f.ranch) continue;
      const ranchInstId = Number(f.instance_id || 0);
      for (const a of f.ranch.animals || []) {
        if (!a?.can_feed) continue;
        feedable.push({
          ranch_inst_id: ranchInstId,
          animal_inst_id: Number(a.animal_inst_id || 0),
          limited_can_used: Boolean(a.limited_can_used),
          raw: a,
        });
      }
    }
    if (feedable.length === 0) return ops;

    const nowMs = this.client.getServerTimeMs ? this.client.getServerTimeMs() : Date.now();
    const normalStage = CONFIG.farm.ranchFeedNormalStage || 'longest';
    const organicStage = CONFIG.farm.ranchFeedOrganicStage || 'near_harvest';

    // 3) 喂普通罐头 (bucket_type=2)：对齐源站默认仅在最长阶段喂本轮未用过普通罐头的动物
    if (normalBucketSecs > 0) {
      const targets = feedable
        .filter((a) => !a.limited_can_used && matchesFeedStage(a.raw, normalStage, nowMs))
        .map(({ ranch_inst_id, animal_inst_id }) => ({ ranch_inst_id, animal_inst_id }));
      if (targets.length > 0) {
        await this.guard.waitAction();
        try {
          await this.client.call(ANIMAL_SVC, 'FeedAnimal', { targets, bucket_type: 2 });
          ops += 1;
        } catch {}
      }
    }

    // 4) 喂有机罐头 (bucket_type=1)：对齐源站默认仅在成熟前 10 分钟冲刺阶段喂有机罐头
    if (organicBucketSecs > 0) {
      const targets = feedable
        .filter((a) => matchesFeedStage(a.raw, organicStage, nowMs))
        .map(({ ranch_inst_id, animal_inst_id }) => ({ ranch_inst_id, animal_inst_id }));
      if (targets.length > 0) {
        await this.guard.waitAction();
        try {
          await this.client.call(ANIMAL_SVC, 'FeedAnimal', { targets, bucket_type: 1 });
          ops += 1;
        } catch {}
      }
    }

    return ops;
  }

  async claimIllustratedRewards() {
    let ops = 0;
    for (const [type, label] of [
      [101, '牧场图鉴'],
      [102, '闪耀图鉴'],
    ]) {
      try {
        const rep = await this.client.call(
          ILLUSTRATED_SVC,
          'ClaimAllRewardsV2',
          { type },
          10000,
          {
            reqType: 'gamepb.ranchpb.ClaimAllRewardsV2Request',
            respType: 'gamepb.ranchpb.ClaimAllRewardsV2Reply',
          }
        );
        const claimed = (rep?.claimed_level_ids?.length || 0) + (rep?.total_rewards?.length || 0);
        if (claimed > 0) {
          ops += 1;
        }
      } catch {
        // 无可领奖励时静默
      }
    }

    // 巨大重量分档位奖励
    try {
      const scoreRep = await this.client.call(
        ILLUSTRATED_SVC,
        'GetRanchWeightScoreV2',
        {},
        10000,
        {
          reqType: 'gamepb.ranchpb.GetRanchWeightScoreV2Request',
          respType: 'gamepb.ranchpb.GetRanchWeightScoreV2Reply',
        }
      );
      const claimable = (scoreRep?.levels || []).filter((lv) => lv && lv.can_claim && !lv.claimed);
      for (const lv of claimable) {
        await this.guard.waitAction();
        try {
          await this.client.call(
            ILLUSTRATED_SVC,
            'ClaimRanchWeightScoreRewardV2',
            { id: Number(lv.id) },
            10000,
            {
              reqType: 'gamepb.ranchpb.ClaimRanchWeightScoreRewardV2Request',
              respType: 'gamepb.ranchpb.ClaimRanchWeightScoreRewardV2Reply',
            }
          );
          ops += 1;
        } catch {
          break;
        }
      }
    } catch {}

    return ops;
  }

  async exchangeInRanchMarket(bag) {
    let poop = getBagItemCount(bag, POOP_ITEM_ID);
    let pineCones = getBagItemCount(bag, PINE_CONE_ITEM_ID);
    const wantPoop = poop >= 3;
    const wantPineCone = pineCones >= 1;
    if (!wantPoop && !wantPineCone) return 0;

    let ops = 0;
    try {
      const market = await this.client.call(
        SHOP_SVC,
        'RotationShopInfo',
        { shop_id: RANCH_MARKET_SHOP_ID },
        10000,
        {
          reqType: 'gamepb.ranchpb.RotationShopInfoRequest',
          respType: 'gamepb.ranchpb.RotationShopInfoReply',
        }
      );
      if (!market?.opened || !market?.present) return 0;

      const nowSec = this.client.getServerTimeSec ? this.client.getServerTimeSec() : Math.floor(Date.now() / 1000);
      const ranchLevel = getRanchLevel(bag);
      const periodDay = Number(market.period_day || 0);
      const roundIndex = Number(market.round_index || 0);

      const parsedGoods = (market.goods || []).map((card) => {
        const costItemId = Number(card.cost_item_id || 0);
        const rewardItemId = Number(card.item_id || 0);
        const origPrice = Number(card.cost_count || 0);
        const discPrice = Number(card.discount_price || 0);
        const inDiscount =
          Number(card.discount_start_time || 0) > 0 &&
          Number(card.discount_start_time) <= nowSec &&
          nowSec < Number(card.discount_end_time || 0);
        const isDiscounted = inDiscount && discPrice > 0 && origPrice > 0 && discPrice < origPrice;
        const unitPrice = (isDiscounted ? discPrice : origPrice) || 0;
        const limit = Number(card.limit_count || 0);
        const used = Number(card.limit_used || 0);
        const remaining = limit > 0 ? Math.max(0, limit - used) : Infinity;
        const condsOk = (card.buy_conds || []).every(
          (c) => c?.type !== '最低等级' || !/^\d+$/.test(String(c.params || '')) || ranchLevel >= Number(c.params)
        );
        return {
          goodsId: Number(card.goods_id || 0),
          costItemId,
          rewardItemId,
          rewardCount: Number(card.item_count || 1),
          unitPrice,
          isDiscounted,
          remaining,
          condsOk,
        };
      });

      // 1) 粑粑兑换有机化肥
      if (wantPoop) {
        const poopCandidates = parsedGoods
          .filter(
            (g) =>
              g.goodsId > 0 &&
              g.costItemId === POOP_ITEM_ID &&
              g.unitPrice > 0 &&
              g.remaining > 0 &&
              g.condsOk &&
              POOP_EXCHANGE_REWARDS.includes(g.rewardItemId)
          )
          .sort(
            (a, b) =>
              POOP_EXCHANGE_REWARDS.indexOf(a.rewardItemId) - POOP_EXCHANGE_REWARDS.indexOf(b.rewardItemId)
          );

        for (const good of poopCandidates) {
          if (poop < good.unitPrice) continue;
          const count = Math.min(Math.floor(poop / good.unitPrice), good.remaining);
          if (count < 1) continue;
          await this.guard.waitAction();
          try {
            await this.client.call(
              SHOP_SVC,
              'RotationBuyGoods',
              {
                goods_id: good.goodsId,
                count,
                period_day: periodDay,
                round_index: roundIndex,
              },
              10000,
              {
                reqType: 'gamepb.ranchpb.RotationBuyGoodsRequest',
                respType: 'gamepb.ranchpb.RotationBuyGoodsReply',
              }
            );
            poop = Math.max(0, poop - good.unitPrice * count);
            ops += 1;
          } catch (e) {
            this.log(`[牧场] 集市粑粑兑换跳过: ${e.message}`, 'WARN');
            break;
          }
        }
      }

      // 2) 松果优先兑换折扣有机化肥 (1008 -> 80013/80012/80011，严格仅限折扣价)
      if (wantPineCone) {
        const pineFertCandidates = parsedGoods
          .filter(
            (g) =>
              g.goodsId > 0 &&
              g.costItemId === PINE_CONE_ITEM_ID &&
              g.isDiscounted &&
              g.unitPrice > 0 &&
              g.remaining > 0 &&
              g.condsOk &&
              PINE_CONE_FERTILIZER_REWARDS.includes(g.rewardItemId)
          )
          .sort(
            (a, b) =>
              PINE_CONE_FERTILIZER_REWARDS.indexOf(a.rewardItemId) -
              PINE_CONE_FERTILIZER_REWARDS.indexOf(b.rewardItemId)
          );

        for (const good of pineFertCandidates) {
          if (pineCones < good.unitPrice) continue;
          const count = Math.min(Math.floor(pineCones / good.unitPrice), good.remaining);
          if (count < 1) continue;
          await this.guard.waitAction();
          try {
            await this.client.call(
              SHOP_SVC,
              'RotationBuyGoods',
              {
                goods_id: good.goodsId,
                count,
                period_day: periodDay,
                round_index: roundIndex,
              },
              10000,
              {
                reqType: 'gamepb.ranchpb.RotationBuyGoodsRequest',
                respType: 'gamepb.ranchpb.RotationBuyGoodsReply',
              }
            );
            pineCones = Math.max(0, pineCones - good.unitPrice * count);
            ops += 1;
          } catch (e) {
            this.log(`[牧场] 集市松果兑折扣有机化肥跳过: ${e.message}`, 'WARN');
            break;
          }
        }
      }

      // 3) 剩余松果兑换牧场金券 (1008 -> 1007)
      if (wantPineCone && pineCones >= 1) {
        const pineCandidates = parsedGoods
          .filter(
            (g) =>
              g.goodsId > 0 &&
              g.costItemId === PINE_CONE_ITEM_ID &&
              g.rewardItemId === RANCH_VOUCHER_ITEM_ID &&
              g.unitPrice > 0 &&
              g.remaining > 0 &&
              g.condsOk
          )
          .sort(
            (a, b) => b.rewardCount / b.unitPrice - a.rewardCount / a.unitPrice || b.rewardCount - a.rewardCount
          );

        for (const good of pineCandidates) {
          if (pineCones < good.unitPrice) continue;
          const count = Math.min(Math.floor(pineCones / good.unitPrice), good.remaining);
          if (count < 1) continue;
          await this.guard.waitAction();
          try {
            await this.client.call(
              SHOP_SVC,
              'RotationBuyGoods',
              {
                goods_id: good.goodsId,
                count,
                period_day: periodDay,
                round_index: roundIndex,
              },
              10000,
              {
                reqType: 'gamepb.ranchpb.RotationBuyGoodsRequest',
                respType: 'gamepb.ranchpb.RotationBuyGoodsReply',
              }
            );
            const costTotal = good.unitPrice * count;
            pineCones = Math.max(0, pineCones - costTotal);
            ops += 1;
          } catch (e) {
            this.log(`[牧场] 集市松果兑金券跳过: ${e.message}`, 'WARN');
            break;
          }
        }
      }
    } catch {
      // 集市未开放或未到访时静默跳过
    }
    return ops;
  }

  async runAnimalLab(facilities, bag) {
    const facility = facilities.find(
      (f) => Number(f.module_type) === 10 && Number(f.facility_id) === LAB_FACILITY_ID
    );
    if (!facility) return 0;

    let ops = 0;
    const ranchLevel = getRanchLevel(bag);
    let active = Number(facility.state) === 1;

    // 达到 26 级且处于可激活状态 (state=3) 时自动解锁动物培育所
    if (!active && Number(facility.state) === 3 && ranchLevel >= LAB_REQUIRED_LEVEL) {
      await this.guard.waitAction();
      try {
        await this.client.call(HOMESTEAD_SVC, 'ActivateFacility', {
          instance_id: Number(facility.instance_id),
        });
        active = true;
        ops += 1;
        this.log('[牧场] 已解锁动物培育所');
      } catch (e) {
        this.log(`[牧场] 解锁动物培育所失败: ${e.message}`, 'WARN');
        return ops;
      }
    }

    if (!active) return ops;

    const labReply = await this.client.call(RANCH_LAB_SVC, 'GetLabInfo', {}).catch((e) => {
      this.log(`[牧场] 读取动物培育所状态失败: ${e.message}`, 'WARN');
      return null;
    });
    const rawInfo = Array.isArray(labReply?.info) ? labReply.info[0] : null;
    if (!rawInfo) return ops;

    // 阶段 1：优先使用免费松果培育次数（field_1=已用松果次数, field_2=松果次数上限）
    const freeTotal = Math.max(0, Number(rawInfo.field_2 || 0));
    const freeUsed = Math.max(0, Number(rawInfo.field_1 || 0));
    let freeRemaining = Math.max(0, freeTotal - freeUsed);
    let paidTotal = Math.max(0, Number(rawInfo.field_4 || 0));
    let paidUsed = Math.max(0, Number(rawInfo.field_3 || 0));
    let paidRemaining = Math.max(0, paidTotal - paidUsed);
    let paidPrice = Math.max(0, Number(rawInfo.field_5 || 0));

    let pineCones = getBagItemCount(bag, 1008); // 松果
    let ranchCoins = getBagItemCount(bag, 1007); // 牧场金券

    const unlockedTargets = labAnimals
      .filter((a) => Number(a.required_level || 1) <= ranchLevel && Number(a.voucher_cost || 0) > 0)
      .sort(
        (a, b) =>
          Number(b.layer || 0) - Number(a.layer || 0) ||
          Number(b.required_level || 0) - Number(a.required_level || 0) ||
          Number(b.animal_id || 0) - Number(a.animal_id || 0)
      );
    if (unlockedTargets.length === 0) return ops;

    const syncLabInfo = (info) => {
      if (!info) return false;
      const nextFreeTotal = Math.max(0, Number(info.field_2 ?? freeTotal));
      const nextFreeUsed = Math.max(0, Number(info.field_1 ?? 0));
      freeRemaining = Math.max(0, nextFreeTotal - nextFreeUsed);
      paidTotal = Math.max(0, Number(info.field_4 ?? paidTotal));
      paidUsed = Math.max(0, Number(info.field_3 ?? paidUsed));
      paidRemaining = Math.max(0, paidTotal - paidUsed);
      paidPrice = Math.max(0, Number(info.field_5 ?? 0));
      return true;
    };

    const appendLabRewards = (items) => {
      if (Array.isArray(items) && Array.isArray(bag.physical_items)) {
        for (const it of items) {
          if (Number(it?.id || 0) > 0 && Number(it?.count || 0) > 0) {
            bag.physical_items.push({ id: Number(it.id), count: Number(it.count), is_locked: false });
          }
        }
      }
    };

    while (freeRemaining > 0 && pineCones >= LAB_PINE_CONE_COST) {
      const target = unlockedTargets.find((a) => ranchCoins >= Number(a.voucher_cost));
      if (!target) break;

      await this.guard.waitAction();
      try {
        const rep = await this.client.call(RANCH_LAB_SVC, 'ResearchAnimal', {
          animal_id: Number(target.animal_id),
        });
        pineCones = Math.max(0, pineCones - LAB_PINE_CONE_COST);
        ranchCoins = Math.max(0, ranchCoins - Number(target.voucher_cost));
        if (!syncLabInfo(rep?.info)) freeRemaining -= 1;
        appendLabRewards(rep?.items);
        ops += 1;
        this.log(`[牧场] 动物培育所免费培育：${target.shine_name}`);
      } catch (e) {
        this.log(`[牧场] 动物培育所培育跳过(${target.name}): ${e.message}`, 'WARN');
        break;
      }
    }

    // 阶段 2：免费次数用完后，允许使用点券(1002)培育（遵守保底，绝不花钻石 1004）
    if (freeRemaining <= 0 && paidRemaining > 0 && paidPrice > 0) {
      const reserve = Math.max(0, Number(CONFIG.farm.ranchLabVoucherMinReserve || 0));
      let voucherBalance = getBagItemCount(bag, 1002);
      if (voucherBalance <= 0) {
        const mainBag = await this.client.call(ITEM_SVC, 'Bag', {}).catch(() => null);
        const mainItems = mainBag?.item_bag?.items || mainBag?.items || [];
        voucherBalance = mainItems
          .filter((it) => Number(it?.id || 0) === 1002)
          .reduce((sum, it) => sum + Number(it?.count || 0), 0);
      }
      let spendable = Math.max(0, voucherBalance - reserve);

      while (paidRemaining > 0 && paidPrice > 0 && spendable >= paidPrice) {
        const target = unlockedTargets.find((a) => ranchCoins >= Number(a.voucher_cost)) || unlockedTargets[0];
        if (!target) break;

        await this.guard.waitAction();
        try {
          const prevPrice = paidPrice;
          const rep = await this.client.call(RANCH_LAB_SVC, 'ResearchAnimal', {
            animal_id: Number(target.animal_id),
          });
          spendable = Math.max(0, spendable - prevPrice);
          if (!syncLabInfo(rep?.info)) {
            paidRemaining -= 1;
          }
          appendLabRewards(rep?.items);
          ops += 1;
          this.log(`[牧场] 动物培育所点券培育：${target.shine_name}`);
        } catch (e) {
          this.log(`[牧场] 动物培育所点券培育跳过(${target.name}): ${e.message}`, 'WARN');
          break;
        }
      }
    }

    return ops;
  }

  async breedEmptyPens(facilities, bag) {
    const pens = facilities
      .filter((f) => f.state === 1 && f.ranch && Number(f.ranch.animal_count || 0) < Number(f.ranch.capacity || 0))
      .map((f) => ({
        instanceId: Number(f.instance_id),
        husbandryType: Number(f.ranch.husbandry_type || 1),
        room: Math.max(0, Number(f.ranch.capacity || 0) - Number(f.ranch.animal_count || 0)),
      }));
    if (pens.length === 0) return 0;

    let ops = 0;

    // 1) 优先把背包里已有的幼崽放进对应窝/棚（闪耀/巨大幼崽优先放养）
    const bagStock = new Map();
    for (const it of bag.physical_items || []) {
      const id = Number(it.id || 0);
      const count = Number(it.count || 0);
      if (id <= 0 || count <= 0 || it.is_locked || !cubMap.has(id)) continue;
      bagStock.set(id, (bagStock.get(id) || 0) + count);
    }

    for (const pen of pens) {
      if (pen.room <= 0) continue;
      const candidates = [...bagStock.entries()]
        .filter(([, cnt]) => cnt > 0)
        .map(([itemId, cnt]) => ({ itemId, cnt, cub: cubMap.get(itemId) }))
        .filter((x) => x.cub && x.cub.husbandryType === pen.husbandryType)
        .sort(
          (a, b) =>
            (b.cub.shineCubItemId > 0 ? 1 : 0) - (a.cub.shineCubItemId > 0 ? 1 : 0) ||
            (b.cub.giantCubItemId > 0 ? 1 : 0) - (a.cub.giantCubItemId > 0 ? 1 : 0) ||
            b.cub.id - a.cub.id ||
            a.itemId - b.itemId
        );

      for (const cand of candidates) {
        if (pen.room <= 0) break;
        const take = Math.min(pen.room, cand.cnt);
        if (take <= 0) continue;
        await this.guard.waitAction();
        try {
          await this.client.call(ANIMAL_SVC, 'PlaceAnimal', {
            items: Array.from({ length: take }, () => ({
              ranch_inst_id: pen.instanceId,
              animal_id: cand.cub.id,
              giant_cub_item_id: cand.cub.giantCubItemId || 0,
              shine_cub_item_id: cand.cub.shineCubItemId || 0,
            })),
          });
          pen.room -= take;
          bagStock.set(cand.itemId, cand.cnt - take);
          ops += take;
          const tag = cand.cub.shineCubItemId ? '闪耀' : cand.cub.giantCubItemId ? '巨大' : '';
        } catch (e) {
          this.log(`[牧场] 放养背包幼崽失败(${cand.cub.name}): ${e.message}`, 'WARN');
        }
      }
    }

    // 2) 仍有空位时，从牧场商店 (shop_id=5) 自动买最高级可买幼崽并自动放养 (auto_add=true)
    const needBuyPens = pens.filter((p) => p.room > 0);
    if (needBuyPens.length === 0) return ops;

    // 读取牧场币余额 (item_id=1007)
    const allBagItems = [...(bag.virtual_items || []), ...(bag.physical_items || [])];
    const ranchCoinItem = allBagItems.find((it) => Number(it.id) === 1007);
    let ranchCoins = ranchCoinItem ? Number(ranchCoinItem.count || 0) : Infinity;

    const shopReply = await this.client.call(SHOP_SVC, 'ShopInfo', { shop_id: 5 }).catch((e) => {
      this.log(`[牧场] 读取幼崽商店失败: ${e.message}`, 'WARN');
      return null;
    });
    const goodsList = shopReply?.goods_list || [];
    if (goodsList.length === 0) return ops;

    const nowSec = this.client.getServerTimeSec ? this.client.getServerTimeSec() : Math.floor(Date.now() / 1000);
    const shopCubs = goodsList
      .map((g) => {
        const itemId = Number(g.item_id || 0);
        const animal = [...animalMap.values()].find((a) => a.cubItemId === itemId) || null;
        if (!animal) return null;
        const limit = Number(g.limit_count || 0);
        const bought = Number(g.bought_num || 0);
        const remaining = limit > 0 ? Math.max(0, limit - bought) : Infinity;
        const inDiscount =
          Number(g.discount_start_time || 0) > 0 &&
          Number(g.discount_start_time) <= nowSec &&
          nowSec < Number(g.discount_end_time || 0);
        const unitPrice = Number(inDiscount ? g.discount_price : g.price) || 0;
        const available = Boolean(g.unlocked) && !g.owned && remaining > 0;
        return {
          goodsId: Number(g.id),
          animal,
          unitPrice,
          remaining,
          available,
        };
      })
      .filter((x) => x && x.available);

    for (const pen of needBuyPens) {
      if (pen.room <= 0) continue;
      // 选该窝/棚已解锁且买得起的最高级幼崽
      const candidates = shopCubs
        .filter((c) => c.animal.husbandryType === pen.husbandryType && c.remaining > 0)
        .filter((c) => c.unitPrice <= 0 || ranchCoins >= c.unitPrice)
        .sort((a, b) => b.animal.id - a.animal.id);

      const chosen = candidates[0];
      if (!chosen) continue;

      const maxByCoin = chosen.unitPrice > 0 ? Math.floor(ranchCoins / chosen.unitPrice) : pen.room;
      const buyCount = Math.min(pen.room, chosen.remaining, maxByCoin);
      if (buyCount <= 0) continue;

      await this.guard.waitAction();
      try {
        await this.client.call(SHOP_SVC, 'BuyGoods', {
          goods_id: chosen.goodsId,
          num: buyCount,
          price: chosen.unitPrice,
          auto_add: true,
        });
        pen.room -= buyCount;
        chosen.remaining -= buyCount;
        if (Number.isFinite(ranchCoins) && chosen.unitPrice > 0) {
          ranchCoins = Math.max(0, ranchCoins - chosen.unitPrice * buyCount);
        }
        ops += buyCount;
      } catch (e) {
        this.log(`[牧场] 购买幼崽失败(${chosen.animal.name}): ${e.message}`, 'WARN');
      }
    }

    return ops;
  }

  async stealFriendsRanch(shouldYield = () => false) {
    const allFriends = await fetchFriends(this.client, 2, this.log).catch(() => []);
    if (!allFriends.length) return false;

    const now = Date.now();
    const eligible = allFriends
      .filter((f) => {
        const gid = Number(f.gid || 0);
        if (gid <= 0) return false;
        const until = this.friendCooldownUntil.get(gid) || 0;
        if (until > now) return false;
        if (until > 0) this.friendCooldownUntil.delete(gid);
        return true;
      })
      .sort((a, b) => Number(a.gid || 0) - Number(b.gid || 0));
    if (!eligible.length) return false;

    const len = eligible.length;
    const start = ((this.nextFriendIndex % len) + len) % len;
    const rotated = [...eligible.slice(start), ...eligible.slice(0, start)];

    const hasStatusSummary = rotated.some((f) => Boolean(f.big_farm_status));
    const canStealFriend = (f) =>
      Boolean(f.big_farm_status?.can_steal || Number(f.big_farm_status?.steal_lot_count || 0) > 0);
    const isActionable = (f) =>
      Boolean(
        canStealFriend(f) ||
          f.big_farm_status?.can_midwife ||
          Number(f.big_farm_status?.midwife_count || 0) > 0 ||
          f.big_farm_status?.can_help ||
          f.big_farm_status?.has_hazard
      );

    const maxPerRound = Math.max(1, Number(CONFIG.farm.friendRanchMaxPerRound || 8));
    // 纯摘要精准筛选：仅进门有可偷/可助产/可清理的好友，可偷排最前，不再塞无状态好友空跑凑数
    let batch;
    if (hasStatusSummary) {
      const actionable = rotated.filter(isActionable);
      actionable.sort((a, b) => (canStealFriend(b) ? 1 : 0) - (canStealFriend(a) ? 1 : 0));
      batch = actionable.slice(0, maxPerRound);
    } else {
      batch = rotated.slice(0, maxPerRound);
    }
    if (!batch.length) return false;

    const summary = { visited: 0, stolen: 0, cleaned: 0, produced: 0, stroked: 0 };
    for (const f of batch) {
      if (summary.visited > 0 && shouldYield()) {
        break;
      }
      const gid = Number(f.gid);
      summary.visited++;
      const res = await this.visitOneFriendRanch(gid);
      if (res.stolen) summary.stolen++;
      if (res.cleaned) summary.cleaned++;
      if (res.produced) summary.produced++;
      summary.stroked += res.stroked;
    }
    this.nextFriendIndex = (start + Math.max(1, summary.visited)) % len;

    if (summary.stolen || summary.cleaned || summary.produced || summary.stroked) {
      this.log('[好友牧场] 巡查完');
      return true;
    }
    return false;
  }

  async visitOneFriendRanch(gid) {
    const myGid = Number(this.client.gid || 0);
    let enteredHost = false;
    const res = { stolen: false, cleaned: false, produced: false, stroked: 0 };

    try {
      await this.guard.waitAction();
      await this.client.call(
        VISIT_SVC,
        'EnterHomestead',
        { host_gid: gid, reason: 2 },
        10000,
        {
          reqType: 'gamepb.ranchpb.EnterHomesteadRequest',
          respType: 'gamepb.ranchpb.EnterHomesteadReply',
        }
      );
      enteredHost = true;

      const detail = await this.client
        .call(ANIMAL_SVC, 'GetRanchDetail', { host_gid: gid })
        .catch(() => null);

      const ranches = detail?.ranches || [];

      // 1. 偷好友货架产物
      const hasStealable = ranches.some((ranch) =>
        (ranch?.shelves || []).some(
          (shelf) =>
            shelf.can_steal &&
            (shelf.lots || []).some(
              (lot) =>
                lot.can_steal &&
                Number(lot.remain_num || 0) > 0 &&
                !(lot.stealers || []).some((id) => Number(id) === myGid)
            )
        )
      );
      if (hasStealable) {
        await this.guard.waitAction();
        await this.client
          .call(
            ANIMAL_SVC,
            'StealProduce',
            { host_gid: gid, targets: [] },
            10000,
            {
              reqType: 'gamepb.animalpb.StealProduceRequest',
              respType: 'gamepb.ranchpb.StealProduceReply',
            }
          )
          .then(() => {
            res.stolen = true;
          })
          .catch(() => {});
      }

      // 2. 顺带帮好友清理牧场污物
      const dirtyIds = ranches
        .filter((r) => (r?.hazards?.length || 0) > 0)
        .map((r) => Number(r.ranch_inst_id || 0))
        .filter((id) => id > 0);
      if (dirtyIds.length > 0) {
        await this.guard.waitAction();
        await this.client
          .call(RANCH_SVC, 'CleanAllRanch', { host_gid: gid, ranch_inst_ids: dirtyIds })
          .then(() => {
            res.cleaned = true;
          })
          .catch(() => {});
      }

      // 3. 顺带帮好友触发动物生产
      const hasProducible = ranches.some((r) => (r?.animals || []).some((a) => a?.can_deliver));
      if (hasProducible) {
        await this.guard.waitAction();
        await this.client
          .call(ANIMAL_SVC, 'TriggerProduce', { host_gid: gid, targets: [] })
          .then(() => {
            res.produced = true;
          })
          .catch(() => {});
      }

      // 4. 顺带抚摸好友巨大动物（今日次数用尽后自动停止）
      if (!this.isDoneToday('ranch_stroke_exhausted')) {
        for (const r of ranches) {
          const ranchInstId = Number(r?.ranch_inst_id || 0);
          if (ranchInstId <= 0) continue;
          for (const a of r.animals || []) {
            const mut = a?.mutation;
            const alreadyStroked = (mut?.stroked_gids || []).some((id) => Number(id) === myGid);
            if (!mut?.strokable || alreadyStroked) continue;
            await this.guard.waitAction();
            try {
              const strokeRep = await this.client.call(RANCH_SVC, 'StrokeAnimal', {
                host_gid: gid,
                target: {
                  ranch_inst_id: ranchInstId,
                  animal_inst_id: Number(a.animal_inst_id || 0),
                },
              });
              res.stroked += 1;
              if (Number(strokeRep?.remaining_times ?? 1) <= 0) {
                this.markDoneToday('ranch_stroke_exhausted');
                break;
              }
            } catch (e) {
              if (/次数|上限|limit/i.test(e.message)) {
                this.markDoneToday('ranch_stroke_exhausted');
              }
              break;
            }
          }
          if (this.isDoneToday('ranch_stroke_exhausted')) break;
        }
      }
    } catch (e) {
      const msg = String(e?.message || '');
      if (/1002002|非好友|不是好友|无权限|访问受限/i.test(msg)) {
        this.friendCooldownUntil.set(gid, Date.now() + FRIEND_INVALID_COOLDOWN_MS);
        this.log(`[好友牧场] 好友暂不可访问(${msg})，稍后跳过`, 'WARN');
      }
    } finally {
      if (enteredHost && this.client.isConnected()) {
        await this.client
          .call(
            VISIT_SVC,
            'LeaveHomestead',
            { host_gid: gid },
            10000,
            {
              reqType: 'gamepb.ranchpb.LeaveHomesteadRequest',
              respType: 'gamepb.ranchpb.LeaveHomesteadReply',
            }
          )
          .catch(() => {});
      }
    }
    return res;
  }
}
