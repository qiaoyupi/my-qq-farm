import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../../config.js';
import { fetchFriends } from './friendList.js';

const ANIMAL_SVC = 'gamepb.animalpb.AnimalService';
const RANCH_SVC = 'gamepb.animalpb.RanchService';
const RANCH_LAB_SVC = 'gamepb.ranchlabpb.RanchLabService';
const HOMESTEAD_SVC = 'gamepb.homesteadpb.HomesteadService';
const FEED_SVC = 'gamepb.homesteadpb.FeedMachineService';
const ITEM_SVC = 'gamepb.itempb.ItemService';
const SHOP_SVC = 'gamepb.shoppb.ShopService';
const TASK_SVC = 'gamepb.taskpb.TaskService';
const VISIT_SVC = 'gamepb.visitpb.VisitService';
const FRIEND_SCAN_INTERVAL_MS = 10 * 60 * 1000;
const LAB_FACILITY_ID = 8001001;
const LAB_REQUIRED_LEVEL = 26;
const LAB_PINE_CONE_COST = 1000;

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
  try {
    const labPath = path.resolve(process.cwd(), 'data', 'MCLabConfig.json');
    const levelPath = path.resolve(process.cwd(), 'data', 'BigFarmLevel.json');
    if (fs.existsSync(labPath)) labAnimals = JSON.parse(fs.readFileSync(labPath, 'utf-8'));
    if (fs.existsSync(levelPath)) ranchLevels = JSON.parse(fs.readFileSync(levelPath, 'utf-8'));
  } catch {}
  return { animalMap, cubMap, labAnimals, ranchLevels };
}

const { animalMap, cubMap, labAnimals, ranchLevels } = loadAnimalTables();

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

function shuffle(arr) {
  const list = arr.slice();
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

export class RanchActions {
  constructor(client, guard, logFn = (m, lvl) => console.log(m)) {
    this.client = client;
    this.guard = guard;
    this.log = logFn;
    this.lastRunAt = 0;
    this.lastFriendRanchAt = 0;
  }

  isUnlocked() {
    return Array.isArray(this.client.unlockedSceneIds) && this.client.unlockedSceneIds.includes(2);
  }

  async runRoutine() {
    if (!this.isUnlocked()) return;
    const now = Date.now();
    const shouldRunOwn = CONFIG.farm.autoRanch && now - this.lastRunAt >= 5 * 60 * 1000;
    const shouldStealFriends =
      CONFIG.farm.stealFriendRanch && now - this.lastFriendRanchAt >= FRIEND_SCAN_INTERVAL_MS;
    if (!shouldRunOwn && !shouldStealFriends) return;

    let entered = false;
    try {
      const sceneReply = await this.client.switchScene(2);
      entered = true;

      if (shouldRunOwn) {
        this.lastRunAt = now;
        await this.runOwnRanch(sceneReply);
      }

      if (shouldStealFriends) {
        this.lastFriendRanchAt = now;
        await this.stealFriendsRanch();
      }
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
  }

  async runOwnRanch(sceneReply) {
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

    // 1. 清理牧场污物/蚊虫
    const dirtyRanchIds = facilities
      .filter((f) => f.ranch && (f.ranch.hazards?.length || 0) > 0)
      .map((f) => Number(f.instance_id));
    if (dirtyRanchIds.length > 0) {
      await this.guard.waitAction();
      await this.client
        .call(RANCH_SVC, 'CleanAllRanch', {
          host_gid: this.client.gid || 0,
          ranch_inst_ids: dirtyRanchIds,
        })
        .catch(() => {});
      ops += dirtyRanchIds.length;
      this.log(`[牧场] 已清理 ${dirtyRanchIds.length} 个栏舍污物`);
    }

    // 2. 一键收获成熟动物和货架产物
    const hasHarvestable = facilities.some(
      (f) =>
        f.ranch &&
        ((f.ranch.animals || []).some((a) => a.can_harvest) ||
          (f.ranch.shelves || []).some((s) => s.can_collect))
    );
    if (hasHarvestable) {
      await this.guard.waitAction();
      await this.client.call(ANIMAL_SVC, 'HarvestRanch', { op: 1 }).catch(() => {});
      ops += 1;
      this.log('[牧场] 已执行一键收获');

      // 收获后刷新一次设施状态，立即感知刚腾出来的空窝/空棚
      const refreshed = await this.client.call(HOMESTEAD_SVC, 'AllCells', {}).catch(() => null);
      if (refreshed?.facilities) {
        facilities = refreshed.facilities;
      }
    }

    // 3. 触发可生产动物生产
    const hasProducible = facilities.some(
      (f) => f.ranch && (f.ranch.animals || []).some((a) => a.can_deliver)
    );
    if (hasProducible) {
      await this.guard.waitAction();
      await this.client
        .call(ANIMAL_SVC, 'TriggerProduce', {
          host_gid: this.client.gid || 0,
          targets: [],
        })
        .catch(() => {});
      ops += 1;
      this.log('[牧场] 已触发动物生产');
    }

    // 4. 读取牧场背包（供自动补养、补牧草、卖产物共用）
    const bag = await this.client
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

    // 5. 动物培育所（26 级自动解锁 + 仅消耗免费松果和牧场金券培育闪耀幼崽，绝不花点券）
    if (CONFIG.farm.autoRanchLab && bag) {
      ops += await this.runAnimalLab(facilities, bag);
    }

    // 6. 自动补养（优先放养背包幼崽/刚培育的闪耀幼崽，空位仍不足时从牧场商店 shop_id=5 自动购买并放养）
    if (CONFIG.farm.autoRanchBreed && bag) {
      ops += await this.breedEmptyPens(facilities, bag);
    }

    // 6. 自动往牧草机补充牧草 (item_id=7001) & 出售牧场产物
    if (bag) {
      const physicalItems = bag.physical_items || [];
      const grassItem = physicalItems.find((it) => Number(it.id) === 7001 && !it.is_locked);
      let grassAvail = Number(grassItem?.count || 0);

      // 统计所有运行中牧草机的总缺口，背包牧草不够时自动从牧场商店 (shop_id=6) 用牧场币补买
      const feedMachines = facilities.filter((f) => f.module_type === 8 && f.state === 1 && f.feed_machine);
      const totalGrassRoom = feedMachines.reduce(
        (sum, f) => sum + Math.max(0, Number(f.capacity || 0) - Number(f.feed_machine.feed_count || 0)),
        0
      );

      if (totalGrassRoom > 0 && grassAvail < totalGrassRoom) {
        const deficit = totalGrassRoom - grassAvail;
        try {
          const allBagItems = [...(bag.virtual_items || []), ...physicalItems];
          const coinItem = allBagItems.find((it) => Number(it.id) === 1007);
          const ranchCoins = coinItem ? Number(coinItem.count || 0) : Infinity;
          const propShop = await this.client.call(SHOP_SVC, 'ShopInfo', { shop_id: 6 });
          const nowSec = Math.floor(Date.now() / 1000);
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
              this.log(`[牧场] 背包牧草不足，已自动购买牧草 x${buyNum}`);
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
          await this.client
            .call(FEED_SVC, 'AddFeed', {
              instance_id: Number(f.instance_id),
              add_count: toAdd,
              use_gold: false,
            })
            .catch(() => {});
          grassAvail -= toAdd;
          ops += 1;
          this.log(`[牧场] 已向牧草机补充牧草 x${toAdd}`);
        }
      }

      if (CONFIG.farm.autoRanchSell) {
        const toSell = physicalItems
          .filter(
            (it) =>
              !it.is_locked &&
              Number(it.count || 0) > 0 &&
              it.item_detail?.ranch_product &&
              (it.show?.sells?.length || 0) > 0
          )
          .map((it) => ({
            id: Number(it.id),
            uid: Number(it.uid || 0),
            count: Number(it.count),
          }));

        if (toSell.length > 0) {
          await this.guard.waitAction();
          await this.client
            .call(
              ITEM_SVC,
              'Sell',
              { items: toSell },
              10000,
              {
                reqType: 'gamepb.ranchpb.SellRequest',
                respType: 'gamepb.ranchpb.SellReply',
              }
            )
            .catch(() => {});
          ops += toSell.length;
          this.log(`[牧场] 已自动出售 ${toSell.length} 组牧场产物`);
        }
      }
    }

    // 7. 领取牧场任务奖励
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
        await this.client
          .call(TASK_SVC, 'ClaimTaskReward', { id, do_shared: Number(t.share_multiple || 0) > 1 })
          .catch(() => {});
        ops += 1;
        this.log(`[牧场] 已领取牧场任务: ${t.desc || `#${id}`}`);
      }
    }

    if (ops > 0) {
      this.log(`[牧场] 本轮牧场巡查完成，共执行 ${ops} 次操作`);
    }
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
        this.log('[牧场] 已自动解锁动物培育所');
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

    // 严格只使用免费松果次数（field_1=已用松果次数, field_2=松果次数上限），绝不碰点券次数 (field_3/field_4)
    const freeTotal = Math.max(0, Number(rawInfo.field_2 || 0));
    const freeUsed = Math.max(0, Number(rawInfo.field_1 || 0));
    let freeRemaining = Math.max(0, freeTotal - freeUsed);
    if (freeRemaining <= 0) return ops;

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
        if (rep?.info) {
          const nextTotal = Math.max(0, Number(rep.info.field_2 || freeTotal));
          const nextUsed = Math.max(0, Number(rep.info.field_1 || 0));
          freeRemaining = Math.max(0, nextTotal - nextUsed);
        } else {
          freeRemaining -= 1;
        }
        // 将新获得的闪耀幼崽同步到当前 bag 缓存，方便后续 breedEmptyPens 直接放养
        if (Array.isArray(rep?.items) && Array.isArray(bag.physical_items)) {
          for (const it of rep.items) {
            if (Number(it?.id || 0) > 0 && Number(it?.count || 0) > 0) {
              bag.physical_items.push({ id: Number(it.id), count: Number(it.count), is_locked: false });
            }
          }
        }
        ops += 1;
        this.log(
          `[牧场] 动物培育所免费培育成功: ${target.shine_name} x1（消耗松果 ${LAB_PINE_CONE_COST} + 金券 ${target.voucher_cost}，本周剩余免费次数 ${freeRemaining}）`
        );
      } catch (e) {
        this.log(`[牧场] 动物培育所培育跳过(${target.name}): ${e.message}`, 'WARN');
        break;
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

    // 1) 优先把背包里已有的幼崽放进对应窝/棚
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
        .sort((a, b) => b.cub.id - a.cub.id || a.itemId - b.itemId);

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
          this.log(`[牧场] 已放养背包幼崽: ${cand.cub.name} x${take}`);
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

    const nowSec = Math.floor(Date.now() / 1000);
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
        this.log(`[牧场] 已自动购买并放养: ${chosen.animal.name}幼崽 x${buyCount}`);
      } catch (e) {
        this.log(`[牧场] 购买幼崽失败(${chosen.animal.name}): ${e.message}`, 'WARN');
      }
    }

    return ops;
  }

  async stealFriendsRanch() {
    const allFriends = await fetchFriends(this.client, 2, this.log).catch(() => []);
    if (!allFriends.length) return;

    const hasStatusSummary = allFriends.some((f) => Boolean(f.big_farm_status));
    const targets = hasStatusSummary
      ? allFriends.filter(
          (f) => f.big_farm_status?.can_steal || Number(f.big_farm_status?.steal_lot_count || 0) > 0
        )
      : allFriends;
    if (!targets.length) return;

    let visited = 0;
    let stolen = 0;
    for (const f of shuffle(targets)) {
      const gid = Number(f.gid);
      visited++;
      if (await this.stealOneFriendRanch(gid)) stolen++;
    }

    if (stolen > 0) {
      this.log(`[好友牧场] 巡查 ${visited} 家牧场完成，成功偷取 ${stolen} 家产物`);
    }
  }

  async stealOneFriendRanch(gid) {
    const myGid = Number(this.client.gid || 0);
    let enteredHost = false;
    let stolen = false;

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
        await this.client.call(
          ANIMAL_SVC,
          'StealProduce',
          { host_gid: gid, targets: [] },
          10000,
          {
            reqType: 'gamepb.animalpb.StealProduceRequest',
            respType: 'gamepb.ranchpb.StealProduceReply',
          }
        );
        stolen = true;
      }
    } catch {
      // 好友可能未开通牧场或已设置限制，静默跳过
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
    return stolen;
  }
}
