import { CONFIG } from '../../config.js';
import { getBagItems } from './farmActions.js';

const DOG_SVC = 'gamepb.dogpb.DogService';
const ITEM_SVC = 'gamepb.itempb.ItemService';
const SHOP_SVC = 'gamepb.shoppb.ShopService';

const DAY_SEC = 24 * 60 * 60;
const MAX_PROTECT_SEC = 30 * DAY_SEC;
const DOG_FOOD_DURATIONS = new Map([
  [90004, 1 * DAY_SEC],
  [90005, 3 * DAY_SEC],
  [90006, 5 * DAY_SEC],
]);

export class PetActions {
  constructor(client, guard, logFn = (m) => console.log(m)) {
    this.client = client;
    this.guard = guard;
    this.log = logFn;
    this.lastRunAt = 0;
    this.pendingGiftClaim = null;
  }

  async claimPendingSkillGifts(pendingCountHint = 0, source = '即时推送') {
    if (!CONFIG.farm.autoPetCare) return 0;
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
          this.log(`[宠物] 已领取同气连枝礼包 x${claimed}（${source}）`);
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

  async runRoutine() {
    if (!CONFIG.farm.autoPetCare) return;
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

      const findBagFood = async () => {
        const bag = await this.client.call(ITEM_SVC, 'Bag', {});
        const counts = new Map();
        for (const it of getBagItems(bag)) {
          const id = Number(it.id || 0);
          if (!DOG_FOOD_DURATIONS.has(id) || it.locked) continue;
          counts.set(id, (counts.get(id) || 0) + Number(it.count || 0));
        }
        const candidates = [];
        for (const [id, stock] of counts.entries()) {
          const dur = DOG_FOOD_DURATIONS.get(id);
          if (stock <= 0 || dur > allowance) continue;
          const count = Math.min(Math.ceil(deficit / dur), stock, Math.floor(allowance / dur));
          if (count > 0) candidates.push({ id, count, dur, gain: count * dur });
        }
        candidates.sort((a, b) => a.dur - b.dur);
        return candidates[0] || null;
      };

      let plan = await findBagFood();

      // 背包没狗粮时，如开启自动买狗粮则从宠物商店 (shop_id=3) 用金币买一份
      if (!plan && CONFIG.farm.autoBuyDogFood) {
        try {
          const shop = await this.client.call(SHOP_SVC, 'ShopInfo', { shop_id: 3 });
          const goods = (shop?.goods_list || []).filter(
            (g) => g.unlocked && DOG_FOOD_DURATIONS.has(Number(g.item_id)) && Number(g.price || 0) > 0
          );
          if (goods.length > 0) {
            goods.sort((a, b) => Number(a.price) - Number(b.price));
            const chosen = goods[0];
            await this.guard.waitAction();
            await this.client.call(SHOP_SVC, 'BuyGoods', {
              goods_id: Number(chosen.id),
              num: 1,
              price: Number(chosen.price),
            });
            this.log(`[宠物] 已从宠物商店购买狗粮 #${chosen.item_id} (单价 ${chosen.price})`);
            plan = await findBagFood();
          }
        } catch (e) {
          this.log(`[宠物] 购买狗粮失败: ${e.message}`, 'WARN');
        }
      }

      if (!plan) return;

      await this.guard.waitAction();
      const fed = await this.client.call(DOG_SVC, 'AddFood', {
        item_id: plan.id,
        count: plan.count,
      });
      const newDays = Math.floor(Number(fed?.protect_time || protectSec) / DAY_SEC);
      this.log(`[宠物] 已自动喂食狗粮 #${plan.id} x${plan.count}，看护剩余约 ${newDays} 天`);
    } catch (e) {
      this.log(`[宠物] 巡查异常: ${e.message}`, 'WARN');
    }
  }
}
