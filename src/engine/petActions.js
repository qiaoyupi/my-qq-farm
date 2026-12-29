import { CONFIG } from '../../config.js';
import { getBagItems } from './farmActions.js';

const DOG_SVC = 'gamepb.dogpb.DogService';
const ITEM_SVC = 'gamepb.itempb.ItemService';
const MALL_SVC = 'gamepb.mallpb.MallService';
const SHOP_SVC = 'gamepb.shoppb.ShopService';

const DAY_SEC = 24 * 60 * 60;
const MAX_PROTECT_SEC = 30 * DAY_SEC;
const GOLD_ITEM_ID = 1001;
const VOUCHER_ITEM_ID = 1002;
const ALLOWED_DOG_FOOD_CURRENCIES = new Set([GOLD_ITEM_ID, VOUCHER_ITEM_ID]);
const DOG_FOOD_MALL_SLOTS = [1, 5];
const DOG_FOOD_DURATIONS = new Map([
  [90004, 1 * DAY_SEC],
  [90005, 3 * DAY_SEC],
  [90006, 5 * DAY_SEC],
]);

function isMallGoodsPurchasable(g, slotType) {
  if (!g || g.is_owned || g.ad_only || g.share?.share_only) return false;
  const limit = g.purchase_limit;
  const limitCount = Number(limit?.limit_count || 0);
  const boughtCount = Number(limit?.bought_count || 0);
  if (limitCount > 0 && boughtCount >= limitCount) return false;
  const hasLimit = Number(limit?.limit_type || 0) > 0 || limitCount > 0;
  if (g.is_available !== true && !(slotType === 1 && !hasLimit)) return false;
  return true;
}

export class PetActions {
  constructor(client, guard, logFn = (m) => console.log(m)) {
    this.client = client;
    this.guard = guard;
    this.log = logFn;
    this.lastRunAt = 0;
    this.pendingGiftClaim = null;
  }

  async claimPendingSkillGifts(pendingCountHint = 0, source = '即时推送') {
    if (this.pendingGiftClaim) return this.pendingGiftClaim;

    const task = (async () => {
      try {
        let pendingCount = Math.max(0, Number(pendingCountHint || 0));
        if (pendingCount <= 0) {
          const info = await this.client.call(DOG_SVC, 'GetDogInfo', {});
          pendingCount = Math.max(0, Number(info?.pending_gift_count || 0));
        }
        if (pendingCount <= 0) return 0;

        await this.guard.waitAction();
        const claim = await this.client.call(DOG_SVC, 'ClaimSkillGifts', {});
        const claimed = Math.max(0, Number(claim?.claimed_count || claim?.item?.count || pendingCount));
        if (claimed > 0) {
          this.log(`[宠物] 已领取同气连枝礼包（${source}）`);
        }
        return claimed;
      } catch (e) {
        this.log(`[宠物] 领取同气连枝礼包失败: ${e.message}`, 'WARN');
        return 0;
      }
    })();

    this.pendingGiftClaim = task;
    try {
      return await task;
    } finally {
      if (this.pendingGiftClaim === task) this.pendingGiftClaim = null;
    }
  }

  async readBagState() {
    const bag = await this.client.call(ITEM_SVC, 'Bag', {});
    const foodCounts = new Map();
    const currencyBalances = new Map([
      [GOLD_ITEM_ID, Number(this.client.userInfo?.gold || 0)],
      [VOUCHER_ITEM_ID, 0],
    ]);
    for (const it of getBagItems(bag)) {
      const id = Number(it?.id || 0);
      const count = Math.max(0, Number(it?.count || 0));
      if (id <= 0 || count <= 0 || it?.locked) continue;
      if (DOG_FOOD_DURATIONS.has(id)) {
        foodCounts.set(id, (foodCounts.get(id) || 0) + count);
      } else if (id === GOLD_ITEM_ID) {
        currencyBalances.set(GOLD_ITEM_ID, count);
      } else if (id === VOUCHER_ITEM_ID) {
        currencyBalances.set(VOUCHER_ITEM_ID, (currencyBalances.get(VOUCHER_ITEM_ID) || 0) + count);
      }
    }
    return { foodCounts, currencyBalances };
  }

  planBagFeed(foodCounts, deficit, allowance, feedAll = false) {
    if (allowance <= 0) return [];
    if (feedAll) {
      const plans = [];
      let rem = allowance;
      const ordered = [...foodCounts.entries()]
        .filter(([, stock]) => stock > 0)
        .map(([id, stock]) => ({ id, stock, dur: DOG_FOOD_DURATIONS.get(id) || 0 }))
        .filter((x) => x.dur > 0)
        .sort((a, b) => a.dur - b.dur);
      for (const item of ordered) {
        const count = Math.min(item.stock, Math.floor(rem / item.dur));
        if (count < 1) continue;
        plans.push({ id: item.id, count, dur: item.dur, gain: count * item.dur });
        rem -= count * item.dur;
      }
      return plans;
    }

    const candidates = [];
    for (const [id, stock] of foodCounts.entries()) {
      const dur = DOG_FOOD_DURATIONS.get(id) || 0;
      if (stock <= 0 || dur <= 0 || dur > allowance) continue;
      const count = Math.min(Math.ceil(deficit / dur), stock, Math.floor(allowance / dur));
      if (count > 0) candidates.push({ id, count, dur, gain: count * dur });
    }
    candidates.sort((a, b) => {
      const aFull = a.gain >= deficit ? 0 : 1;
      const bFull = b.gain >= deficit ? 0 : 1;
      return aFull - bFull || (aFull === 0 ? a.gain - b.gain : b.gain - a.gain) || a.dur - b.dur;
    });
    return candidates[0] ? [candidates[0]] : [];
  }

  // 对齐 qq-farm-bot-li pet-care-auto.ts：优先查 MallService 商城狗粮（自带币种与奖励，支持金币 1001 与点券 1002，绝不花钻石 1004），宠物店 shop_id=3 作回退
  async findDogFoodOffers(currencyBalances, deficit) {
    const nowSec = this.client.getServerTimeSec ? this.client.getServerTimeSec() : Math.floor(Date.now() / 1000);
    const offers = [];

    for (const slotType of DOG_FOOD_MALL_SLOTS) {
      try {
        const rep = await this.client.call(MALL_SVC, 'GetMallListBySlotType', {
          slot_type: slotType,
          is_manual_open: false,
          global_scene_id: 1,
        });
        for (const g of rep?.goods_list || []) {
          if (!isMallGoodsPurchasable(g, slotType)) continue;
          const currencyId = Number(g.price?.id || 0);
          if (!ALLOWED_DOG_FOOD_CURRENCIES.has(currencyId)) continue;
          const rewards = Array.isArray(g.reward_items) ? g.reward_items : [];
          const foodRewards = rewards.filter((r) => DOG_FOOD_DURATIONS.has(Number(r?.id || 0)));
          if (foodRewards.length === 0) continue;

          const basePrice = Number(g.price?.count || 0);
          const discPrice = Number(g.discount_price || 0);
          const promoActive =
            discPrice > 0 &&
            Number(g.promotion_start_time || 0) <= nowSec &&
            nowSec < Number(g.promotion_end_time || 0);
          const price = promoActive ? discPrice : basePrice;
          const balance = currencyBalances.get(currencyId) || 0;
          if (price <= 0 || balance < price) continue;

          const totalDuration = foodRewards.reduce(
            (sum, r) => sum + (DOG_FOOD_DURATIONS.get(Number(r.id)) || 0) * Math.max(1, Number(r.count || 1)),
            0
          );
          offers.push({
            source: 'mall',
            goodsId: Number(g.goods_id),
            currencyId,
            price,
            duration: totalDuration,
            isCombo: foodRewards.length > 1,
          });
        }
      } catch {
        // 单个商城页签失败不影响其他页签或商店回退
      }
    }

    try {
      const shop = await this.client.call(SHOP_SVC, 'ShopInfo', { shop_id: 3 });
      const goldBalance = currencyBalances.get(GOLD_ITEM_ID) || 0;
      for (const g of shop?.goods_list || []) {
        const itemId = Number(g?.item_id || 0);
        const dur = DOG_FOOD_DURATIONS.get(itemId) || 0;
        const price = Number(g?.price || 0);
        const limit = Number(g?.limit_count || 0);
        const bought = Number(g?.bought_num || 0);
        if (!g?.unlocked || dur <= 0 || price <= 0 || goldBalance < price) continue;
        if (limit > 0 && bought >= limit) continue;
        offers.push({
          source: 'shop',
          goodsId: Number(g.id),
          currencyId: GOLD_ITEM_ID,
          price,
          duration: dur * Math.max(1, Number(g.item_count || 1)),
          isCombo: false,
        });
      }
    } catch {
      // 商店回退失败静默
    }

    offers.sort((a, b) => {
      const aOver = a.duration >= deficit ? 0 : 1;
      const bOver = b.duration >= deficit ? 0 : 1;
      // 金币优先于点券，同币种优先刚好够且溢出最小
      return (
        (a.currencyId === GOLD_ITEM_ID ? 0 : 1) - (b.currencyId === GOLD_ITEM_ID ? 0 : 1) ||
        aOver - bOver ||
        (aOver === 0 ? a.duration - b.duration : b.duration - a.duration) ||
        a.price - b.price
      );
    });
    return offers;
  }

  async runRoutine() {
    // 宠物巡查间隔至少 30 分钟
    if (Date.now() - this.lastRunAt < 30 * 60 * 1000) return;
    this.lastRunAt = Date.now();

    try {
      const info = await this.client.call(DOG_SVC, 'GetDogInfo', {});
      const pendingGifts = Number(info?.pending_gift_count || 0);

      // 1. 领取护主犬“同气连枝”待拾取礼包
      if (pendingGifts > 0) {
        await this.claimPendingSkillGifts(pendingGifts, '定期巡查');
      }

      // 2. 自动补狗粮
      const activeDogId = Number(info?.current_dog_id || 0);
      if (!activeDogId) return;

      const protectSec = Number(info?.protect_time || 0);
      const maxProtectSec = Number(info?.max_protect_time || MAX_PROTECT_SEC);
      const targetDays = Math.max(1, Math.min(30, Number(CONFIG.farm.petTargetDays || 3)));
      const targetSec = targetDays * DAY_SEC;
      const triggerSec = Math.floor(maxProtectSec / 3);

      // 仅在看护剩余时间不足总容量（默认 30 天）的 1/3（即 10 天）时才补充狗粮
      if (protectSec >= triggerSec) return;

      const allowance = Math.max(0, maxProtectSec - protectSec);
      const deficit = Math.max(targetSec, triggerSec) - protectSec;

      let bagState = await this.readBagState();
      let plans = this.planBagFeed(bagState.foodCounts, deficit, allowance, false);
      let boughtCombo = false;

      // 背包没狗粮时，优先从商城 (MallService) 买，宠物商店 (shop_id=3) 作回退（仅允许金币 1001 与点券 1002，绝不花钻石 1004）
      if (plans.length === 0) {
        try {
          const offers = await this.findDogFoodOffers(bagState.currencyBalances, deficit);
          const chosen = offers[0];
          if (chosen) {
            await this.guard.waitAction();
            if (chosen.source === 'mall') {
              await this.client.call(MALL_SVC, 'Purchase', {
                goods_id: chosen.goodsId,
                count: 1,
              });
              boughtCombo = Boolean(chosen.isCombo || chosen.currencyId === VOUCHER_ITEM_ID);
              this.log(`[宠物] 已从商城购买狗粮（${chosen.currencyId === VOUCHER_ITEM_ID ? '点券' : '金币'}）`);
            } else {
              await this.client.call(SHOP_SVC, 'BuyGoods', {
                goods_id: chosen.goodsId,
                num: 1,
                price: chosen.price,
              });
              this.log('[宠物] 已从宠物商店购买狗粮');
            }
            bagState = await this.readBagState();
            plans = this.planBagFeed(bagState.foodCounts, deficit, allowance, boughtCombo);
          }
        } catch (e) {
          this.log(`[宠物] 购买狗粮失败: ${e.message}`, 'WARN');
        }
      }

      if (plans.length === 0) return;

      let fedAny = false;
      for (const plan of plans) {
        await this.guard.waitAction();
        await this.client.call(DOG_SVC, 'AddFood', {
          item_id: plan.id,
          count: plan.count,
        });
        fedAny = true;
      }
      if (fedAny) {
        this.log('[宠物] 已自动喂食狗粮');
      }
    } catch (e) {
      this.log(`[宠物] 巡查异常: ${e.message}`, 'WARN');
    }
  }
}
