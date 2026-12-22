import { CONFIG } from '../../config.js';
import { getPlantBySeedId, getSeedName } from './plantData.js';

const PLANT_SVC = 'gamepb.plantpb.PlantService';
const SHOP_SVC = 'gamepb.shoppb.ShopService';
const ITEM_SVC = 'gamepb.itempb.ItemService';
const PHASE_MATURE = 6;
const PHASE_DEAD = 7;

function toMs(ts) {
  const n = Number(ts || 0);
  if (!n) return 0;
  return n > 1e12 ? n : n * 1000;
}

export function getBagItems(bagReply) {
  if (bagReply?.item_bag?.items?.length) return bagReply.item_bag.items;
  return bagReply?.items || [];
}

export class FarmActions {
  constructor(client) {
    this.client = client;
    this.fertilizerEmptyUntil = new Map();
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
    const nowMs = Date.now();

    const parsed = rawLands.map((l) => {
      const plant = l.plant || null;
      const hasPlant = Boolean(plant && Number(plant.id || 0) !== 0);
      const phases = hasPlant ? plant.phases || [] : [];

      let currentPhase = 0;
      let matureAtMs = 0;
      let hasDryTime = false;
      let hasWeedTime = false;
      let hasInsectTime = false;

      for (const p of phases) {
        const beginMs = toMs(p.begin_time);
        if (p.phase === PHASE_MATURE && beginMs > 0) {
          matureAtMs = beginMs;
        }
        if (beginMs > 0 && beginMs <= nowMs) {
          currentPhase = p.phase;
          if (toMs(p.dry_time) > 0 && toMs(p.dry_time) <= nowMs) hasDryTime = true;
          if (toMs(p.weeds_time) > 0 && toMs(p.weeds_time) <= nowMs) hasWeedTime = true;
          if (toMs(p.insect_time) > 0 && toMs(p.insect_time) <= nowMs) hasInsectTime = true;
        }
      }

      const needsWater = Boolean(Number(plant?.dry_num || 0) > 0 || hasDryTime);
      const needsWeed = Boolean((plant?.weed_owners?.length || 0) > 0 || hasWeedTime);
      const needsInsect = Boolean((plant?.insect_owners?.length || 0) > 0 || hasInsectTime);

      return {
        id: Number(l.id),
        unlocked: Boolean(l.unlocked),
        level: Number(l.level || 0),
        couldUnlock: Boolean(l.could_unlock),
        couldUpgrade: Boolean(l.could_upgrade),
        isEmpty: Boolean(l.unlocked) && !hasPlant,
        isMature: Boolean(l.unlocked) && hasPlant && currentPhase === PHASE_MATURE,
        isWithered: Boolean(l.unlocked) && hasPlant && currentPhase === PHASE_DEAD,
        needsCare: Boolean(l.unlocked) && hasPlant && (needsWater || needsWeed || needsInsect),
        needsWater,
        needsWeed,
        needsInsect,
        matureAtMs,
        plantName: plant?.name || '',
        raw: l,
      };
    });

    parsed.socialEvents = socialEvents;
    return parsed;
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

    // 1. 先查背包里有没有可用种子（自动跳过已种光的种子）
    try {
      const bag = await this.client.call(ITEM_SVC, 'Bag', {});
      const items = getBagItems(bag);
      if (preferredSeedId > 0 && !excludeSeedIds.has(preferredSeedId)) {
        const hit = items.find(
          (it) => Number(it.id) === preferredSeedId && Number(it.count || 0) > 0 && !it.locked
        );
        if (hit) return preferredSeedId;
      }
      const bagSeeds = items
        .filter(
          (it) =>
            Number(it.count || 0) > 0 &&
            !it.locked &&
            !excludeSeedIds.has(Number(it.id)) &&
            getPlantBySeedId(it.id)
        )
        .sort((a, b) => Number(b.id) - Number(a.id));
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
        const nowSec = Math.floor(Date.now() / 1000);
        const goodsList = (shop.goods_list || [])
          .filter(
            (g) =>
              g.unlocked &&
              !g.owned &&
              Number(g.item_id || 0) > 0 &&
              Number(g.price || 0) > 0 &&
              !excludeSeedIds.has(Number(g.item_id)) &&
              (Number(g.limit_count || 0) === 0 || Number(g.bought_num || 0) < Number(g.limit_count))
          )
          .map((g) => {
            const inDiscount =
              Number(g.discount_start_time || 0) > 0 &&
              Number(g.discount_start_time) <= nowSec &&
              nowSec < Number(g.discount_end_time || 0);
            const unitPrice = Number(inDiscount ? g.discount_price : g.price) || Number(g.price) || 0;
            const limit = Number(g.limit_count || 0);
            const limitLeft = limit > 0 ? Math.max(0, limit - Number(g.bought_num || 0)) : Infinity;
            return { raw: g, id: Number(g.id), seedId: Number(g.item_id), unitPrice, limitLeft };
          })
          .filter((g) => g.unitPrice > 0 && g.limitLeft > 0);

        let target = null;
        if (preferredSeedId > 0 && !excludeSeedIds.has(preferredSeedId)) {
          target = goodsList.find((g) => g.seedId === preferredSeedId) || null;
        }
        if (!target && goodsList.length > 0) {
          // 按单价/等级从高到低挑选买得起的种子
          const gold = Number(this.client.userInfo?.gold || 0);
          const sorted = [...goodsList].sort((a, b) => b.unitPrice - a.unitPrice);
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
      console.log(`[Action] 种植地块 #${landId} (${getSeedName(seedId)} / ID=${seedId})`);
      try {
        await this.client.call(PLANT_SVC, 'Plant', {
          items: [
            {
              seed_id: seedId,
              land_ids: [landId],
              auto_slave: false,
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
    const mode = String(CONFIG.farm.fertilizerMode || 'normal').toLowerCase();
    if (mode === 'both') return [1011, 1012];
    if (mode === 'organic') return [1012];
    return [Number(CONFIG.farm.fertilizerId || 1011)];
  }

  async fertilize(landIds) {
    const ids = Array.isArray(landIds) ? landIds : [landIds];
    if (!ids.length) return 0;
    const fertIds = this.resolveFertilizerIds();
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

  async careBatch(waterIds = [], weedIds = [], insectIds = [], socialEventItemIds = []) {
    const hostGid = this.client.gid || 0;
    if (waterIds.length > 0) {
      console.log(`[Action] 批量浇水 (${waterIds.length} 块)`);
      await this.client.call(PLANT_SVC, 'WaterLand', { land_ids: waterIds, host_gid: hostGid });
    }
    const farmIds = Array.from(new Set([...weedIds, ...insectIds]));
    if (farmIds.length > 0 || socialEventItemIds.length > 0) {
      console.log(`[Action] 批量务农(除草/除虫) (${farmIds.length} 块)`);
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
      socialEventItemIds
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
