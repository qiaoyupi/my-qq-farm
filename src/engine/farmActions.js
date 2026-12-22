import { CONFIG } from '../../config.js';
import {
  getPlantById,
  getPlantBySeedId,
  getPlantExpPerHour,
  getSeedName,
  isInvalidSeedId,
} from './plantData.js';

const PLANT_SVC = 'gamepb.plantpb.PlantService';
const SHOP_SVC = 'gamepb.shoppb.ShopService';
const ITEM_SVC = 'gamepb.itempb.ItemService';
const PHASE_MATURE = 6;
const PHASE_DEAD = 7;
const HEIBULIN_SEED_ID = 20017; // 黑布林种子（琼酿换万金核心原料）

function toMs(ts) {
  const n = Number(ts || 0);
  if (!n) return 0;
  return n > 1e12 ? n : n * 1000;
}

export function getBagItems(bagReply) {
  if (bagReply?.item_bag?.items?.length) return bagReply.item_bag.items;
  return bagReply?.items || [];
}

function getCurrentPhaseVal(plant, nowMs) {
  const phases = Array.isArray(plant?.phases) ? plant.phases : [];
  if (phases.length === 0) return 0;
  let currentPhase = 0;
  for (const p of phases) {
    const beginMs = toMs(p?.begin_time);
    if (beginMs > 0 && beginMs <= nowMs) {
      currentPhase = Number(p.phase || 0);
    }
  }
  if (currentPhase === 0) {
    currentPhase = Number(phases[0]?.phase || 0);
  }
  return currentPhase;
}

function hasRemainingSeasons(plant) {
  if (!plant) return false;
  const plantId = Number(plant.id || 0);
  const cfg = plantId > 0 ? getPlantById(plantId) : null;
  const totalSeason = Math.max(1, Number(cfg?.seasons || 1));
  const rawSeason = Number(plant.season || 0);
  const currentSeason = rawSeason > 0 ? rawSeason : 1;
  return currentSeason > 1 || currentSeason < totalSeason;
}

export class FarmActions {
  constructor(client) {
    this.client = client;
    this.fertilizerEmptyUntil = new Map();
  }

  getServerNowMs() {
    return this.client.getServerTimeMs ? this.client.getServerTimeMs() : Date.now();
  }

  getServerNowSec() {
    return this.client.getServerTimeSec ? this.client.getServerTimeSec() : Math.floor(Date.now() / 1000);
  }

  toLocalMs(serverMs) {
    if (!serverMs || serverMs <= 0) return 0;
    return this.client.serverTimeToLocalMs ? this.client.serverTimeToLocalMs(serverMs) : serverMs;
  }

  isFertilizerEmpty(fertilizerId) {
    const until = this.fertilizerEmptyUntil.get(Number(fertilizerId)) || 0;
    if (!until) return false;
    if (Date.now() >= until) {
      this.fertilizerEmptyUntil.delete(Number(fertilizerId));
      return false;
    }
    return true;
  }

  async fetchLandsRaw() {
    return this.client.call(PLANT_SVC, 'AllLands', {
      host_gid: this.client.gid || 0,
    });
  }

  async fetchLands() {
    const resp = await this.fetchLandsRaw();
    const rawLands = resp.lands || [];
    const socialEvents = resp.social_events || [];
    const nowMs = this.getServerNowMs();

    // 识别 2x2 等多格作物的从属地块（master_land_id / slave_land_ids），避免重复操作从属格
    const landsById = new Map();
    const slaveIds = new Set();
    for (const l of rawLands) {
      const id = Number(l?.id || 0);
      if (id > 0) landsById.set(id, l);
    }
    for (const l of rawLands) {
      const id = Number(l?.id || 0);
      const masterId = Number(l?.master_land_id || 0);
      if (masterId > 0 && masterId !== id) {
        const masterLand = landsById.get(masterId);
        if (masterLand?.plant && (masterLand.plant.phases?.length || 0) > 0) {
          slaveIds.add(id);
        }
      }
      for (const sid of l?.slave_land_ids || []) {
        const s = Number(sid || 0);
        if (s > 0 && s !== id && l?.plant && (l.plant.phases?.length || 0) > 0) {
          slaveIds.add(s);
        }
      }
    }

    const parsed = rawLands.map((l) => {
      const id = Number(l.id);
      const isOccupiedSlave = slaveIds.has(id);
      const plant = l.plant || null;
      const hasPlant = Boolean(!isOccupiedSlave && plant && Number(plant.id || 0) !== 0);
      const phases = hasPlant ? plant.phases || [] : [];

      let currentPhase = 0;
      let matureAtServerMs = 0;
      let hasDryTime = false;
      let hasWeedTime = false;
      let hasInsectTime = false;

      for (const p of phases) {
        const beginMs = toMs(p.begin_time);
        if (p.phase === PHASE_MATURE && beginMs > 0) {
          matureAtServerMs = beginMs;
        }
        if (beginMs > 0 && beginMs <= nowMs) {
          currentPhase = p.phase;
          if (toMs(p.dry_time) > 0 && toMs(p.dry_time) <= nowMs) hasDryTime = true;
          if (toMs(p.weeds_time) > 0 && toMs(p.weeds_time) <= nowMs) hasWeedTime = true;
          if (toMs(p.insect_time) > 0 && toMs(p.insect_time) <= nowMs) hasInsectTime = true;
        }
      }

      const needsWater = hasPlant && Boolean(Number(plant?.dry_num || 0) > 0 || hasDryTime);
      const needsWeed = hasPlant && Boolean((plant?.weed_owners?.length || 0) > 0 || hasWeedTime);
      const needsInsect = hasPlant && Boolean((plant?.insect_owners?.length || 0) > 0 || hasInsectTime);
      const leftInorcFertTimes = hasPlant ? Number(plant?.left_inorc_fert_times || 0) : 0;
      const isMature = Boolean(l.unlocked) && hasPlant && currentPhase === PHASE_MATURE;
      const isWithered = Boolean(l.unlocked) && hasPlant && currentPhase === PHASE_DEAD;
      const isGrowing = Boolean(l.unlocked) && hasPlant && !isMature && !isWithered;
      const canNormalFertilize = isGrowing && leftInorcFertTimes > 0;

      return {
        id,
        unlocked: Boolean(l.unlocked),
        isOccupiedSlave,
        level: Number(l.level || 0),
        couldUnlock: Boolean(l.could_unlock),
        couldUpgrade: Boolean(l.could_upgrade),
        isEmpty: Boolean(l.unlocked) && !isOccupiedSlave && !hasPlant,
        isGrowing,
        isMature,
        isWithered,
        canNormalFertilize,
        needsCare: Boolean(l.unlocked) && hasPlant && (needsWater || needsWeed || needsInsect),
        needsWater,
        needsWeed,
        needsInsect,
        matureAtServerMs,
        matureAtMs: matureAtServerMs > 0 ? this.toLocalMs(matureAtServerMs) : 0,
        plantName: plant?.name || '',
        raw: l,
      };
    });

    parsed.socialEvents = socialEvents;
    return parsed;
  }

  /**
   * 对齐源站 resolveRemovableHarvestedLands：
   * 根据收获回包（缺省时补拉一次 AllLands）区分“真正枯萎可铲除”和“多季作物进入下一季仍在生长”。
   * 状态仍未知的地块宁可跳过也不强行铲除，防止误铲多季/合种作物。
   */
  async classifyHarvestedLands(harvestedLandIds, harvestReplies = []) {
    const ids = [...new Set((harvestedLandIds || []).map(Number).filter((n) => n > 0))];
    if (ids.length === 0) return { removable: [], growing: [] };

    const nowMs = this.getServerNowMs();
    const classifyFromMap = (targetIds, map) => {
      const removable = [];
      const growing = [];
      const unknown = [];
      for (const id of targetIds) {
        const land = map.get(id);
        if (!land) {
          unknown.push(id);
          continue;
        }
        const plant = land.plant;
        if (!plant || Number(plant.id || 0) === 0 || !Array.isArray(plant.phases) || plant.phases.length === 0) {
          removable.push(id);
          continue;
        }
        const phaseVal = getCurrentPhaseVal(plant, nowMs);
        if (phaseVal === PHASE_DEAD || phaseVal === 0) {
          removable.push(id);
        } else if ((phaseVal >= 1 && phaseVal <= PHASE_MATURE) || hasRemainingSeasons(plant)) {
          growing.push(id);
        } else {
          unknown.push(id);
        }
      }
      return { removable, growing, unknown };
    };

    const replyMap = new Map();
    const list = Array.isArray(harvestReplies) ? harvestReplies : [harvestReplies];
    for (const rep of list) {
      for (const land of rep?.land || []) {
        const id = Number(land?.id || 0);
        if (id > 0) replyMap.set(id, land);
      }
    }

    const first = classifyFromMap(ids, replyMap);
    const removable = [...first.removable];
    const growing = [...first.growing];

    if (first.unknown.length > 0) {
      try {
        const latest = await this.fetchLandsRaw();
        const latestMap = new Map();
        for (const land of latest?.lands || []) {
          const id = Number(land?.id || 0);
          if (id > 0) latestMap.set(id, land);
        }
        const second = classifyFromMap(first.unknown, latestMap);
        removable.push(...second.removable);
        growing.push(...second.growing);
      } catch {
        // 补拉失败时跳过未知地块，不盲目铲除
      }
    }

    return {
      removable: [...new Set(removable)],
      growing: [...new Set(growing)],
    };
  }

  async harvest(landIds) {
    const ids = Array.isArray(landIds) ? landIds : [landIds];
    if (!ids.length) return null;
    console.log(`[Action] 收获地块 ${ids.length > 1 ? `(${ids.length} 块)` : `#${ids[0]}`}`);
    return this.client.call(PLANT_SVC, 'Harvest', {
      land_ids: ids,
      host_gid: this.client.gid || 0,
      is_all: ids.length > 1,
    });
  }

  async clear(landIds) {
    const ids = Array.isArray(landIds) ? landIds : [landIds];
    if (!ids.length) return null;
    console.log(`[Action] 铲除枯萎地块 ${ids.length > 1 ? `(${ids.length} 块)` : `#${ids[0]}`}`);
    return this.client.call(PLANT_SVC, 'RemovePlant', {
      land_ids: ids,
    });
  }

  async resolveSeedToPlant(needCount = 1, excludeSeedIds = new Set()) {
    const preferredSeedId = Number(CONFIG.farm.defaultSeedId || 0);

    // 1. 先查背包里有没有可用种子（过滤无效作物；启用琼酿换万金时优先黑布林，其余按每小时经验效率优先）
    try {
      const bag = await this.client.call(ITEM_SVC, 'Bag', {});
      const items = getBagItems(bag);
      if (preferredSeedId > 0 && !excludeSeedIds.has(preferredSeedId) && !isInvalidSeedId(preferredSeedId)) {
        const hit = items.find(
          (it) => Number(it.id) === preferredSeedId && Number(it.count || 0) > 0 && !it.locked
        );
        if (hit) return preferredSeedId;
      }
      const bagSeeds = items
        .filter((it) => {
          const sid = Number(it.id || 0);
          return (
            Number(it.count || 0) > 0 &&
            !it.locked &&
            !excludeSeedIds.has(sid) &&
            !isInvalidSeedId(sid) &&
            getPlantBySeedId(sid)
          );
        })
        .sort((a, b) => {
          const aid = Number(a.id);
          const bid = Number(b.id);
          if (CONFIG.farm.autoQingMei) {
            if (aid === HEIBULIN_SEED_ID && bid !== HEIBULIN_SEED_ID) return -1;
            if (bid === HEIBULIN_SEED_ID && aid !== HEIBULIN_SEED_ID) return 1;
          }
          const aExpH = getPlantExpPerHour(aid);
          const bExpH = getPlantExpPerHour(bid);
          if (bExpH !== aExpH) return bExpH - aExpH;
          return bid - aid;
        });
      if (bagSeeds.length > 0 && (preferredSeedId <= 0 || excludeSeedIds.has(preferredSeedId))) {
        return Number(bagSeeds[0].id);
      }
    } catch {
      // 查背包失败则直接走商店或默认种子
    }

    // 2. 背包没有其他可用种子且允许自动买种时，去种子商店 (shop_id=2) 买
    if (CONFIG.farm.autoBuySeed) {
      try {
        const shop = await this.client.call(SHOP_SVC, 'ShopInfo', { shop_id: 2 });
        const nowSec = this.getServerNowSec();
        const goodsList = (shop.goods_list || [])
          .filter((g) => {
            const sid = Number(g.item_id || 0);
            if (sid <= 0 || excludeSeedIds.has(sid) || isInvalidSeedId(sid)) return false;
            return (
              g.unlocked &&
              !g.owned &&
              Number(g.price || 0) > 0 &&
              (Number(g.limit_count || 0) === 0 || Number(g.bought_num || 0) < Number(g.limit_count))
            );
          })
          .map((g) => {
            const seedId = Number(g.item_id);
            const plantCfg = getPlantBySeedId(seedId);
            const inDiscount =
              Number(g.discount_start_time || 0) > 0 &&
              Number(g.discount_start_time) <= nowSec &&
              nowSec < Number(g.discount_end_time || 0);
            const unitPrice = Number(inDiscount ? g.discount_price : g.price) || Number(g.price) || 0;
            const limit = Number(g.limit_count || 0);
            const limitLeft = limit > 0 ? Math.max(0, limit - Number(g.bought_num || 0)) : Infinity;
            return {
              raw: g,
              id: Number(g.id),
              seedId,
              size: Math.max(1, Number(plantCfg?.size || 1)),
              expPerHour: getPlantExpPerHour(seedId),
              unitPrice,
              limitLeft,
            };
          })
          .filter((g) => g.unitPrice > 0 && g.limitLeft > 0);

        let target = null;
        if (preferredSeedId > 0 && !excludeSeedIds.has(preferredSeedId)) {
          target = goodsList.find((g) => g.seedId === preferredSeedId) || null;
        }
        if (!target && goodsList.length > 0) {
          // 优先买单格作物中买得起且每小时经验效率最高的种子，无配置时按单价降序兜底
          const singleGrid = goodsList.filter((g) => g.size === 1);
          const pool = singleGrid.length > 0 ? singleGrid : goodsList;
          const gold = Number(this.client.userInfo?.gold || 0);
          const sorted = [...pool].sort(
            (a, b) => b.expPerHour - a.expPerHour || b.unitPrice - a.unitPrice
          );
          target =
            sorted.find((g) => gold <= 0 || g.unitPrice <= gold) ||
            sorted[sorted.length - 1];
        }

        if (target) {
          const gold = Number(this.client.userInfo?.gold || 0);
          const maxByGold = gold > 0 ? Math.max(1, Math.floor(gold / target.unitPrice)) : needCount;
          const buyNum = Math.max(1, Math.min(needCount, target.limitLeft, maxByGold));
          await this.client.call(SHOP_SVC, 'BuyGoods', {
            goods_id: target.id,
            num: buyNum,
            price: target.unitPrice,
          });
          if (this.client.userInfo && gold > 0) {
            this.client.userInfo.gold = Math.max(0, gold - target.unitPrice * buyNum);
          }
          console.log(`[Action] 商店购买种子: ${getSeedName(target.seedId)} (ID=${target.seedId}) x${buyNum}`);
          return target.seedId;
        }
      } catch (e) {
        console.warn('[Action] 自动购买种子失败:', e.message);
      }
    }

    return preferredSeedId > 0 && !excludeSeedIds.has(preferredSeedId) ? preferredSeedId : 20001;
  }

  async plantBestSeed(landId, preselectedSeedId = 0, remainingEmpty = 1, exhaustedSeedIds = new Set()) {
    let seedId = preselectedSeedId || (await this.resolveSeedToPlant(remainingEmpty, exhaustedSeedIds));
    for (let attempt = 0; attempt < 3; attempt++) {
      const plantCfg = getPlantBySeedId(seedId);
      const autoSlave = Boolean(plantCfg && Number(plantCfg.size || 1) > 1);
      console.log(`[Action] 种植地块 #${landId} (${getSeedName(seedId)} / ID=${seedId})`);
      try {
        await this.client.call(PLANT_SVC, 'Plant', {
          items: [
            {
              seed_id: seedId,
              land_ids: [landId],
              auto_slave: autoSlave,
            },
          ],
        });
        return seedId;
      } catch (e) {
        const msg = String(e?.message || '');
        // 当前种子种光了 -> 记入已耗尽集合，切到背包里的下一种种子；背包全没了就自动去商店买
        if ((msg.includes('1000019') || msg.includes('不足')) && attempt < 2) {
          exhaustedSeedIds.add(seedId);
          console.warn(`[Action] ${getSeedName(seedId)} 已种完，切换背包其他种子或商店补买...`);
          seedId = await this.resolveSeedToPlant(Math.max(1, remainingEmpty), exhaustedSeedIds);
          continue;
        }
        throw e;
      }
    }
    return seedId;
  }

  resolveFertilizerIds() {
    const mode = String(CONFIG.farm.fertilizerMode || 'smart').toLowerCase();
    if (mode === 'smart') return [1011];
    if (mode === 'both') return [1011, 1012];
    if (mode === 'organic') return [1012];
    return [Number(CONFIG.farm.fertilizerId || 1011)];
  }

  async fertilize(landIds, explicitFertIds = null) {
    const ids = Array.isArray(landIds) ? landIds : [landIds];
    if (!ids.length) return 0;
    const fertIds = Array.isArray(explicitFertIds) ? explicitFertIds : this.resolveFertilizerIds();
    let appliedTypes = 0;

    for (const fertilizerId of fertIds) {
      if (this.isFertilizerEmpty(fertilizerId)) continue;
      const label = fertilizerId === 1012 ? '有机化肥' : '普通化肥';
      try {
        console.log(`[Action] 施${label} ${ids.length > 1 ? `(${ids.length} 块)` : `#${ids[0]}`}`);
        await this.client.call(PLANT_SVC, 'Fertilize', {
          land_ids: ids,
          fertilizer_id: fertilizerId,
        });
        appliedTypes += 1;
      } catch (e) {
        const msg = String(e?.message || '');
        if (msg.includes('1000019') || msg.includes('容器不足') || msg.includes('容器为空')) {
          console.warn(`[Action] ${label}容器已空，5 分钟内暂停施${label}`);
          this.fertilizerEmptyUntil.set(fertilizerId, Date.now() + 5 * 60 * 1000);
          continue;
        }
        if (msg.includes('1001024') || msg.includes('1001025')) {
          continue;
        }
        throw e;
      }
    }
    return appliedTypes;
  }

  async fertilizeNormalOnly(landIds) {
    return this.fertilize(landIds, [1011]);
  }

  // 对齐源站 farm/land-analysis.ts getFastMatureLands：筛选距离成熟 <= thresholdSec（默认 300 秒）的生长中地块
  getFastMatureLandIds(lands, thresholdSec = Number(CONFIG.farm.fertilizerSmartSeconds || 300)) {
    const threshold = Math.max(0, Number(thresholdSec || 0));
    if (threshold <= 0) return [];
    const nowMs = this.getServerNowMs();
    const fastIds = [];
    for (const l of lands || []) {
      if (!l || !l.unlocked || l.isOccupiedSlave || !l.isGrowing) continue;
      const matureMs = Number(l.matureAtServerMs || 0);
      if (matureMs <= 0) continue;
      const remainSec = Math.floor((matureMs - nowMs) / 1000);
      if (remainSec >= 0 && remainSec <= threshold) {
        fastIds.push(l.id);
      }
    }
    return fastIds;
  }

  // 对齐源站 farm/api.ts fertilizeOrganicLoop：对临近成熟地块逐块循环施有机肥催熟（1000~1500ms 间隔）
  async fertilizeOrganicLoop(landIds, delayMsOverride = null) {
    const ids = [...new Set((landIds || []).map(Number).filter((n) => n > 0))];
    if (!ids.length || this.isFertilizerEmpty(1012)) return 0;
    const maxOps = Math.min(240, ids.length * 20);
    const active = [...ids];
    let applied = 0;
    let cursor = 0;

    while (active.length > 0 && applied < maxOps) {
      if (applied > 0) {
        const waitMs =
          typeof delayMsOverride === 'number'
            ? delayMsOverride
            : 1000 + Math.floor(Math.random() * 501);
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }
      const landId = active[cursor % active.length];
      try {
        await this.client.call(PLANT_SVC, 'Fertilize', {
          land_ids: [landId],
          fertilizer_id: 1012,
        });
        applied += 1;
        cursor = (cursor + 1) % active.length;
      } catch (e) {
        const msg = String(e?.message || '');
        if (msg.includes('1000019') || msg.includes('容器不足') || msg.includes('容器为空')) {
          console.warn('[Action] 有机化肥容器已空，5 分钟内暂停有机催熟');
          this.fertilizerEmptyUntil.set(1012, Date.now() + 5 * 60 * 1000);
          break;
        }
        // 当前地块已成熟或无法继续施肥，移出催熟队列继续下一块
        const idx = active.indexOf(landId);
        if (idx >= 0) active.splice(idx, 1);
        if (active.length > 0) cursor = cursor % active.length;
      }
    }
    if (applied > 0) {
      console.log(`[Action] 智能有机肥催熟完成（${ids.length} 块地，共施有机肥 ${applied} 次）`);
    }
    return applied;
  }

  async careBatch(waterIds = [], weedIds = [], insectIds = [], socialEventItemIds = [], fallbackLandId = 0) {
    const hostGid = this.client.gid || 0;
    if (waterIds.length > 0) {
      console.log(`[Action] 批量浇水 (${waterIds.length} 块)`);
      await this.client.call(PLANT_SVC, 'WaterLand', { land_ids: waterIds, host_gid: hostGid });
    }
    let farmIds = Array.from(new Set([...weedIds, ...insectIds]));
    // 对齐源站 farm/scheduler.ts：仅有农场级社交道具（青蛙/烟花/小兔子等）无草虫时，
    // Farming 仍需携带一块有效作物地块，否则服务端会拒绝空的 land_ids
    if (farmIds.length === 0 && socialEventItemIds.length > 0 && Number(fallbackLandId) > 0) {
      farmIds = [Number(fallbackLandId)];
    }
    if (farmIds.length > 0) {
      console.log(`[Action] 批量务农(除草/除虫/社交道具) (${farmIds.length} 块)`);
      try {
        await this.client.call(PLANT_SVC, 'Farming', {
          land_ids: farmIds,
          host_gid: hostGid,
          field_3: 0,
          field_4: 0,
          social_event_item_ids: socialEventItemIds,
        });
      } catch {
        if (weedIds.length > 0) {
          await this.client.call(PLANT_SVC, 'WeedOut', { land_ids: weedIds, host_gid: hostGid });
        }
        if (insectIds.length > 0) {
          await this.client.call(PLANT_SVC, 'Insecticide', { land_ids: insectIds, host_gid: hostGid });
        }
      }
    }
  }

  async care(land, socialEventItemIds = []) {
    return this.careBatch(
      land.needsWater ? [land.id] : [],
      land.needsWeed ? [land.id] : [],
      land.needsInsect ? [land.id] : [],
      socialEventItemIds,
      land.id
    );
  }

  async unlockLand(landId) {
    console.log(`[Action] 自动解锁新土地 #${landId}`);
    return this.client.call(PLANT_SVC, 'UnlockLand', {
      land_id: landId,
      do_shared: false,
    });
  }

  async upgradeLand(landId) {
    console.log(`[Action] 自动升级土地 #${landId}`);
    return this.client.call(PLANT_SVC, 'UpgradeLand', {
      land_id: landId,
    });
  }
}
