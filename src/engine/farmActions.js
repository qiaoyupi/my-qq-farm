import { CONFIG } from '../../config.js';
import {
  buildPlantingLayouts,
  getPlantById,
  getPlantBySeedId,
  getPlantExpPerHour,
  getSeedName,
  isInvalidSeedId,
  selectNonOverlappingLayouts,
} from './plantData.js';

const PLANT_SVC = 'gamepb.plantpb.PlantService';
const SHOP_SVC = 'gamepb.shoppb.ShopService';
const ITEM_SVC = 'gamepb.itempb.ItemService';
const PHASE_MATURE = 6;
const PHASE_DEAD = 7;

export function getLandTypeByLevel(level) {
  const lv = Number(level || 0);
  if (lv === 6) return 'blue-crystal';
  if (lv >= 5) return 'purple-gold';
  if (lv === 4) return 'gold';
  if (lv === 3) return 'black';
  if (lv === 2) return 'red';
  return 'normal';
}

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
    this.fertilizerEmptyLoggedAt = new Map();
  }

  noteFertilizerEmpty(fertilizerId, label, actionText) {
    const id = Number(fertilizerId);
    const now = Date.now();
    this.fertilizerEmptyUntil.set(id, now + 5 * 60 * 1000);
    const lastLogged = this.fertilizerEmptyLoggedAt.get(id) || 0;
    if (now - lastLogged >= 2 * 60 * 60 * 1000) {
      this.fertilizerEmptyLoggedAt.set(id, now);
      console.log(`[Action] ${label}容器已空，暂缓${actionText}（补充后自动恢复，2 小时内不再重复提示）`);
    }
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
        landType: getLandTypeByLevel(l.level),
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
    const rep = await this.client.call(PLANT_SVC, 'Harvest', {
      land_ids: ids,
      host_gid: this.client.gid || 0,
      is_all: ids.length > 1,
    });
    console.log(`[Action] 收获地块 ${ids.length > 1 ? `(${ids.length} 块)` : `#${ids[0]}`}`);
    return rep;
  }

  async clear(landIds) {
    const ids = Array.isArray(landIds) ? landIds : [landIds];
    if (!ids.length) return null;
    const rep = await this.client.call(PLANT_SVC, 'RemovePlant', {
      land_ids: ids,
    });
    console.log(`[Action] 铲除枯萎地块 ${ids.length > 1 ? `(${ids.length} 块)` : `#${ids[0]}`}`);
    return rep;
  }

  async getBagSeedsList(excludeSeedIds = new Set()) {
    const preferredSeedId = Number(CONFIG.farm.defaultSeedId || 0);
    const priorityList = Array.isArray(CONFIG.farm.bagSeedPriority)
      ? CONFIG.farm.bagSeedPriority.map((id) => Number(id)).filter((id) => id > 0)
      : [];
    const priorityIndex = new Map(priorityList.map((id, idx) => [id, idx]));
    const bag = await this.client.call(ITEM_SVC, 'Bag', {});
    const items = getBagItems(bag);
    const merged = new Map();
    for (const it of items) {
      const sid = Number(it?.id || 0);
      const count = Number(it?.count || 0);
      if (sid <= 0 || count <= 0 || it?.locked) continue;
      if (excludeSeedIds.has(sid) || isInvalidSeedId(sid)) continue;
      const plantCfg = getPlantBySeedId(sid);
      if (!plantCfg) continue;
      const prev = merged.get(sid);
      if (prev) {
        prev.count += count;
      } else {
        merged.set(sid, {
          seedId: sid,
          name: getSeedName(sid),
          count,
          plantSize: Math.max(1, Number(plantCfg.size || 1)),
          expPerHour: getPlantExpPerHour(sid),
        });
      }
    }
    return [...merged.values()].sort((a, b) => {
      const pa = priorityIndex.has(a.seedId) ? priorityIndex.get(a.seedId) : Infinity;
      const pb = priorityIndex.has(b.seedId) ? priorityIndex.get(b.seedId) : Infinity;
      if (pa !== pb) return pa - pb;
      if (preferredSeedId > 0) {
        if (a.seedId === preferredSeedId && b.seedId !== preferredSeedId) return -1;
        if (b.seedId === preferredSeedId && a.seedId !== preferredSeedId) return 1;
      }
      if (b.expPerHour !== a.expPerHour) return b.expPerHour - a.expPerHour;
      return b.seedId - a.seedId;
    });
  }

  filterLandIdsByFertilizerTypes(landIds, landLevelMap = null) {
    const ids = [...new Set((landIds || []).map(Number).filter((n) => n > 0))];
    if (!ids.length || !(landLevelMap instanceof Map) || landLevelMap.size === 0) return ids;
    const allowed = Array.isArray(CONFIG.farm.fertilizerLandTypes)
      ? new Set(CONFIG.farm.fertilizerLandTypes.map((t) => String(t).trim()).filter(Boolean))
      : null;
    if (!allowed || allowed.size === 0) return ids;
    return ids.filter((id) => {
      if (!landLevelMap.has(id)) return true;
      return allowed.has(getLandTypeByLevel(landLevelMap.get(id)));
    });
  }

  /**
   * 对齐源站 planting.ts：
   * 1. 优先消耗背包可用种子，支持 2x2 等多格作物完整坐标布局（不传 auto_slave）；
   * 2. 支持按 bagSeedPriority 排序与 bagSeedLandTypes 过滤目标土地类型；
   * 3. 任一种子因任意原因种植失败或无合法布局时，立刻跳过并顺延尝试下一种，绝不死磕卡死整轮；
   * 4. 背包种子用完或均无法放置后，再按商店策略买种补齐剩余空地。
   */
  async plantEmptyLands(emptyLandIds, waitAction = null, logFn = null, landLevelMap = null) {
    const emit = (msg, lvl = 'INFO') => {
      if (typeof logFn === 'function') logFn(msg, lvl);
      else if (lvl === 'WARN') console.warn(msg);
      else console.log(msg);
    };
    const pause = async () => {
      if (typeof waitAction === 'function') await waitAction();
    };

    let remaining = [...new Set((emptyLandIds || []).map(Number).filter((n) => n > 0))];
    if (remaining.length === 0) return { plantedIds: [], remainingLandIds: [], opCount: 0 };

    const plantedIds = [];
    const failedSeedIds = new Set();
    let opCount = 0;

    // 1. 优先种背包里的可用种子
    let bagSeeds = [];
    try {
      bagSeeds = await this.getBagSeedsList(failedSeedIds);
    } catch (e) {
      emit(`[农田] 读取背包种子失败，改走商店补种: ${e.message}`, 'WARN');
    }

    const landTypeRuleMap =
      CONFIG.farm.bagSeedLandTypes && typeof CONFIG.farm.bagSeedLandTypes === 'object'
        ? CONFIG.farm.bagSeedLandTypes
        : {};

    for (const seed of bagSeeds) {
      if (remaining.length === 0) break;
      if (failedSeedIds.has(seed.seedId)) continue;

      const rawAllowedTypes = landTypeRuleMap[seed.seedId] ?? landTypeRuleMap[String(seed.seedId)];
      let eligibleRemaining = remaining;
      if (Array.isArray(rawAllowedTypes) && rawAllowedTypes.length > 0 && landLevelMap instanceof Map && landLevelMap.size > 0) {
        const allowedTypes = new Set(rawAllowedTypes.map((t) => String(t).trim()).filter(Boolean));
        if (allowedTypes.size > 0) {
          eligibleRemaining = remaining.filter((id) => {
            if (!landLevelMap.has(id)) return false;
            return allowedTypes.has(getLandTypeByLevel(landLevelMap.get(id)));
          });
        }
      }
      if (eligibleRemaining.length === 0) continue;

      const allLayouts = buildPlantingLayouts(eligibleRemaining, seed.plantSize);
      const layouts = selectNonOverlappingLayouts(allLayouts, seed.count);
      if (layouts.length === 0) {
        continue;
      }

      const batchPlantedIds = [];
      for (const layout of layouts) {
        await pause();
        try {
          await this.client.call(PLANT_SVC, 'Plant', {
            items: [
              {
                seed_id: seed.seedId,
                land_ids: layout.landIds,
              },
            ],
          });
          batchPlantedIds.push(...layout.landIds);
          plantedIds.push(layout.anchorLandId);
          const usedSet = new Set(layout.landIds);
          remaining = remaining.filter((id) => !usedSet.has(id));
          opCount += 1;
        } catch (e) {
          failedSeedIds.add(seed.seedId);
          emit(
            `[农田] 背包种子 ${seed.name}(ID=${seed.seedId}) 种植失败，本轮跳过并尝试下一种: ${e.message}`,
            'WARN'
          );
          break;
        }
      }
      if (batchPlantedIds.length > 0) {
        const sizeTag = seed.plantSize > 1 ? ` ${seed.plantSize}x${seed.plantSize}` : '';
        console.log(
          batchPlantedIds.length > 1
            ? `[Action] 批量种植${sizeTag} ${batchPlantedIds.length} 块地 (${seed.name} / ID=${seed.seedId})`
            : `[Action] 种植${sizeTag}地块 #${batchPlantedIds[0]} (${seed.name} / ID=${seed.seedId})`
        );
      }
    }

    // 2. 仍有空地且开启自动买种时，去种子商店补买种植
    if (remaining.length > 0 && CONFIG.farm.autoBuySeed) {
      const preferredSeedId = Number(CONFIG.farm.defaultSeedId || 0);
      try {
        const shop = await this.client.call(SHOP_SVC, 'ShopInfo', { shop_id: 2 });
        const nowSec = this.getServerNowSec();
        const goodsList = (shop.goods_list || [])
          .filter((g) => {
            const sid = Number(g.item_id || 0);
            if (sid <= 0 || failedSeedIds.has(sid) || isInvalidSeedId(sid)) return false;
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
              id: Number(g.id),
              seedId,
              size: Math.max(1, Number(plantCfg?.size || 1)),
              expPerHour: getPlantExpPerHour(seedId),
              unitPrice,
              limitLeft,
            };
          })
          .filter((g) => g.unitPrice > 0 && g.limitLeft > 0);

        const singleGrid = goodsList.filter((g) => g.size === 1);
        const pool = singleGrid.length > 0 ? singleGrid : goodsList;
        const candidates = [...pool].sort(
          (a, b) => b.expPerHour - a.expPerHour || b.unitPrice - a.unitPrice
        );
        if (preferredSeedId > 0) {
          const idx = candidates.findIndex((g) => g.seedId === preferredSeedId);
          if (idx > 0) candidates.unshift(...candidates.splice(idx, 1));
        }

        for (const target of candidates) {
          if (remaining.length === 0) break;
          if (failedSeedIds.has(target.seedId)) continue;
          const allLayouts = buildPlantingLayouts(remaining, target.size);
          const gold = Number(this.client.userInfo?.gold || 0);
          const maxByGold = gold > 0 ? Math.floor(gold / target.unitPrice) : allLayouts.length;
          if (gold > 0 && maxByGold <= 0) continue;
          const layouts = selectNonOverlappingLayouts(
            allLayouts,
            Math.min(allLayouts.length, target.limitLeft, maxByGold)
          );
          if (layouts.length === 0) continue;

          const buyNum = layouts.length;
          await pause();
          await this.client.call(SHOP_SVC, 'BuyGoods', {
            goods_id: target.id,
            num: buyNum,
            price: target.unitPrice,
          });
          if (this.client.userInfo && gold > 0) {
            this.client.userInfo.gold = Math.max(0, gold - target.unitPrice * buyNum);
          }
          console.log(`[Action] 商店购买种子: ${getSeedName(target.seedId)} (ID=${target.seedId}) x${buyNum}`);

          const batchPlantedIds = [];
          for (const layout of layouts) {
            await pause();
            try {
              await this.client.call(PLANT_SVC, 'Plant', {
                items: [
                  {
                    seed_id: target.seedId,
                    land_ids: layout.landIds,
                  },
                ],
              });
              batchPlantedIds.push(...layout.landIds);
              plantedIds.push(layout.anchorLandId);
              const usedSet = new Set(layout.landIds);
              remaining = remaining.filter((id) => !usedSet.has(id));
              opCount += 1;
            } catch (e) {
              failedSeedIds.add(target.seedId);
              emit(`[农田] 商店种子 ${getSeedName(target.seedId)} 种植跳过: ${e.message}`, 'WARN');
              break;
            }
          }
          if (batchPlantedIds.length > 0) {
            console.log(
              batchPlantedIds.length > 1
                ? `[Action] 批量种植 ${batchPlantedIds.length} 块地 (${getSeedName(target.seedId)} / ID=${target.seedId})`
                : `[Action] 种植地块 #${batchPlantedIds[0]} (${getSeedName(target.seedId)} / ID=${target.seedId})`
            );
          }
        }
      } catch (e) {
        emit(`[农田] 自动购买补种失败: ${e.message}`, 'WARN');
      }
    }

    return { plantedIds: [...new Set(plantedIds)], remainingLandIds: remaining, opCount };
  }

  async resolveSeedToPlant(needCount = 1, excludeSeedIds = new Set()) {
    try {
      const bagSeeds = await this.getBagSeedsList(excludeSeedIds);
      if (bagSeeds.length > 0) return bagSeeds[0].seedId;
    } catch {}
    const preferredSeedId = Number(CONFIG.farm.defaultSeedId || 0);
    return preferredSeedId > 0 && !excludeSeedIds.has(preferredSeedId) ? preferredSeedId : 20001;
  }

  async plantBestSeed(landId, preselectedSeedId = 0, remainingEmpty = 1, exhaustedSeedIds = new Set()) {
    const res = await this.plantEmptyLands([landId]);
    if (res.plantedIds.length === 0) throw new Error('未能成功种植');
    return preselectedSeedId;
  }

  resolveFertilizerIds() {
    const mode = String(CONFIG.farm.fertilizerMode || 'smart').toLowerCase();
    if (mode === 'smart') return [1011];
    if (mode === 'both') return [1011, 1012];
    if (mode === 'organic') return [1012];
    return [Number(CONFIG.farm.fertilizerId || 1011)];
  }

  // 一键批量施肥：所有普通/有机施肥均以单次批量请求提交；若普通肥批次因个别地块已施过/成熟返回 1001024/1001025，则刷新筛选仍可施地块后再批量补一次
  async fertilize(landIds, explicitFertIds = null) {
    const ids = [...new Set((Array.isArray(landIds) ? landIds : [landIds]).map(Number).filter((n) => n > 0))];
    if (!ids.length) return 0;
    const fertIds = Array.isArray(explicitFertIds) ? explicitFertIds : this.resolveFertilizerIds();
    let appliedTypes = 0;

    for (const fertilizerId of fertIds) {
      if (this.isFertilizerEmpty(fertilizerId)) continue;
      const label = fertilizerId === 1012 ? '有机化肥' : '普通化肥';
      try {
        await this.client.call(PLANT_SVC, 'Fertilize', {
          land_ids: ids,
          fertilizer_id: fertilizerId,
        });
        this.fertilizerEmptyUntil.delete(Number(fertilizerId));
        this.fertilizerEmptyLoggedAt.delete(Number(fertilizerId));
        appliedTypes += 1;
        console.log(`[Action] 一键批量施${label} (${ids.length} 块)`);
      } catch (e) {
        const msg = String(e?.message || '');
        if (msg.includes('1000019') || msg.includes('容器不足') || msg.includes('容器为空')) {
          this.noteFertilizerEmpty(fertilizerId, label, `施${label}`);
          continue;
        }
        if (msg.includes('1001024') || msg.includes('1001025')) {
          // 个别地块已施过或已成熟导致整批被拒时，重新拉取土地状态筛出仍可施普通肥的地块，再一次性批量补施
          if (fertilizerId === 1011 && ids.length > 1) {
            try {
              const latest = await this.fetchLands();
              const validSet = new Set(latest.filter((l) => l.canNormalFertilize).map((l) => l.id));
              const retryIds = ids.filter((id) => validSet.has(id));
              if (retryIds.length > 0 && retryIds.length < ids.length) {
                await this.client.call(PLANT_SVC, 'Fertilize', {
                  land_ids: retryIds,
                  fertilizer_id: fertilizerId,
                });
                this.fertilizerEmptyUntil.delete(Number(fertilizerId));
                appliedTypes += 1;
                console.log(`[Action] 重试一键批量施${label} (${retryIds.length} 块)`);
              }
            } catch {}
          }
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

  // 批量一键有机催熟循环：每轮把所有仍在生长的临熟地块打包成一次批量 Fertilize 请求，绝不逐块发包
  async fertilizeOrganicLoop(landIds, delayMsOverride = null) {
    let active = [...new Set((landIds || []).map(Number).filter((n) => n > 0))];
    if (!active.length || this.isFertilizerEmpty(1012)) return 0;
    const maxRounds = 20;
    let rounds = 0;

    while (active.length > 0 && rounds < maxRounds) {
      if (rounds > 0) {
        const waitMs =
          typeof delayMsOverride === 'number'
            ? delayMsOverride
            : 1000 + Math.floor(Math.random() * 501);
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }
      try {
        const rep = await this.client.call(PLANT_SVC, 'Fertilize', {
          land_ids: active,
          fertilizer_id: 1012,
        });
        this.fertilizerEmptyUntil.delete(1012);
        this.fertilizerEmptyLoggedAt.delete(1012);
        rounds += 1;

        // 根据回包里的最新阶段，踢掉已经成熟或枯萎的地块
        const changed = Array.isArray(rep?.land) ? rep.land : [];
        if (changed.length > 0) {
          const nowMs = this.getServerNowMs();
          const doneIds = new Set();
          for (const land of changed) {
            const id = Number(land?.id || 0);
            if (!id) continue;
            const phase = getCurrentPhaseVal(land.plant, nowMs);
            if (!land.plant || Number(land.plant.id || 0) === 0 || phase === PHASE_MATURE || phase === PHASE_DEAD) {
              doneIds.add(id);
            }
          }
          if (doneIds.size > 0) {
            active = active.filter((id) => !doneIds.has(id));
          }
        }
      } catch (e) {
        const msg = String(e?.message || '');
        if (msg.includes('1000019') || msg.includes('容器不足') || msg.includes('容器为空')) {
          this.noteFertilizerEmpty(1012, '有机化肥', '有机催熟');
          break;
        }
        // 部分地块已成熟导致本批被拒：刷新土地筛出仍在生长的地块后继续批量催熟
        try {
          const latest = await this.fetchLands();
          const growingSet = new Set(latest.filter((l) => l.isGrowing).map((l) => l.id));
          const nextActive = active.filter((id) => growingSet.has(id));
          if (nextActive.length === 0 || nextActive.length === active.length) break;
          active = nextActive;
        } catch {
          break;
        }
      }
    }
    if (rounds > 0) {
      console.log(`[Action] 一键批量有机催熟完成（共 ${rounds} 轮批量施肥）`);
    }
    return rounds;
  }

  async careBatch(waterIds = [], weedIds = [], insectIds = [], socialEventItemIds = [], fallbackLandId = 0) {
    const hostGid = this.client.gid || 0;
    let careOps = 0;
    if (waterIds.length > 0) {
      await this.client.call(PLANT_SVC, 'WaterLand', { land_ids: waterIds, host_gid: hostGid });
      console.log(`[Action] 批量浇水 (${waterIds.length} 块)`);
      careOps += waterIds.length;
    }
    let farmIds = Array.from(new Set([...weedIds, ...insectIds]));
    // 对齐源站 farm/scheduler.ts：仅有农场级社交道具（青蛙/烟花/小兔子等）无草虫时，
    // Farming 仍需携带一块有效作物地块，否则服务端会拒绝空的 land_ids
    if (farmIds.length === 0 && socialEventItemIds.length > 0 && Number(fallbackLandId) > 0) {
      farmIds = [Number(fallbackLandId)];
    }
    if (farmIds.length > 0) {
      try {
        await this.client.call(PLANT_SVC, 'Farming', {
          land_ids: farmIds,
          host_gid: hostGid,
          field_3: 0,
          field_4: 0,
          social_event_item_ids: socialEventItemIds,
        });
        const parts = [];
        if (weedIds.length > 0) parts.push(`除草 ${weedIds.length} 块`);
        if (insectIds.length > 0) parts.push(`除虫 ${insectIds.length} 块`);
        if (socialEventItemIds.length > 0) parts.push(`清理社交道具 ${socialEventItemIds.length} 个`);
        console.log(`[Action] 批量务农: ${parts.join('、') || `${farmIds.length} 块`}`);
        careOps += Math.max(1, weedIds.length + insectIds.length + socialEventItemIds.length);
      } catch {
        if (weedIds.length > 0) {
          await this.client.call(PLANT_SVC, 'WeedOut', { land_ids: weedIds, host_gid: hostGid });
          console.log(`[Action] 批量除草 (${weedIds.length} 块)`);
          careOps += weedIds.length;
        }
        if (insectIds.length > 0) {
          await this.client.call(PLANT_SVC, 'Insecticide', { land_ids: insectIds, host_gid: hostGid });
          console.log(`[Action] 批量除虫 (${insectIds.length} 块)`);
          careOps += insectIds.length;
        }
      }
    }
    return careOps;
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
    const rep = await this.client.call(PLANT_SVC, 'UnlockLand', {
      land_id: landId,
      do_shared: false,
    });
    console.log(`[Action] 自动解锁新土地 #${landId}`);
    return rep;
  }

  async upgradeLand(landId) {
    const rep = await this.client.call(PLANT_SVC, 'UpgradeLand', {
      land_id: landId,
    });
    console.log(`[Action] 自动升级土地 #${landId}`);
    return rep;
  }
}
