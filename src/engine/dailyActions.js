import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../../config.js';
import { getBagItems } from './farmActions.js';
import { getFruitName, isFruitItemId, getSeedName, getItemInfo } from './plantData.js';

const ITEM_SVC = 'gamepb.itempb.ItemService';
const TASK_SVC = 'gamepb.taskpb.TaskService';
const EMAIL_SVC = 'gamepb.emailpb.EmailService';
const MALL_SVC = 'gamepb.mallpb.MallService';
const QQVIP_SVC = 'gamepb.qqvippb.QQVipService';
const SHARE_SVC = 'gamepb.sharepb.ShareService';
const ILLUSTRATED_SVC = 'gamepb.illustratedpb.IllustratedService';
const SOLAR_SVC = 'gamepb.solartermspb.SolarTermsV2Service';
const MYSTERY_SVC = 'gamepb.mysteryshoppb.MysteryShopService';
const SHOP_SVC = 'gamepb.shoppb.ShopService';
const ACTIVITY_SVC = 'gamepb.activitypb.ActivityService';
const GOLD_ITEM_ID = 1001;
const GOLD_BEAN_ITEM_ID = 1005;
const LIMITED_MALL_SLOT_TYPE = 5;
const GOLD_BEAN_COLLECTION_GOODS_ID = 1047;
const GOLD_BEAN_COLLECTION_GIFT_ITEM_ID = 101619;
const RARE_SHOP_ID = 8;
const PERIODIC_CHECK_MS = 30 * 60 * 1000;
const ILLUSTRATED_CHECK_MS = 5 * 60 * 1000;
const ACTIVITY_WINDOWS_TTL_MS = 5 * 60 * 1000;

let cachedSolarConfig = null;
function loadSolarConfig() {
  if (cachedSolarConfig) return cachedSolarConfig;
  try {
    const p = path.resolve(process.cwd(), 'data', 'solar-calendar.json');
    cachedSolarConfig = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf-8')) : { events: [], seasons: [] };
  } catch {
    cachedSolarConfig = { events: [], seasons: [] };
  }
  return cachedSolarConfig;
}

const FERTILIZER_PACK_IDS = new Set([
  100003, 100004,
  80001, 80002, 80003, 80004,
  80011, 80012, 80013, 80014,
]);
const NORMAL_FERT_HOURS = new Map([[80001, 1], [80002, 4], [80003, 8], [80004, 12]]);
const ORGANIC_FERT_HOURS = new Map([[80011, 1], [80012, 4], [80013, 8], [80014, 12]]);
const CONTAINER_LIMIT_HOURS = 990;
const CHARITY_SETTLEMENT_GIFT_ID = 101604;
const COMPANION_GIFT_ID = 101351;
const CHARITY_GIFT_COOLDOWN_MS = 5 * 60 * 1000;

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function isLocked(item) {
  return item?.locked === true || item?.locked === 1 || item?.locked === '1';
}

export function isSellConditionSatisfied(condition, context = {}) {
  const parts = String(condition || '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const sep = part.indexOf(':');
      if (sep < 0) return { type: part, value: '' };
      return { type: part.slice(0, sep).trim(), value: part.slice(sep + 1).trim() };
    });
  if (parts.length === 0) return false;
  const nowSec = Number(context.nowSec) || Math.floor(Date.now() / 1000);
  return parts.every(({ type, value }) => {
    if (type === '道具过期后') {
      const expireTime = Number(context.expireTime || 0);
      return expireTime > 0 && nowSec >= expireTime;
    }
    if (!context.activityWindowsLoaded || !value) return false;
    const win = context.activityWindows?.get(value);
    const ended = !win || win.endTime <= nowSec;
    const active = Boolean(win && win.beginTime <= nowSec && nowSec <= win.endTime);
    if (type === '活动结束后') return ended;
    if (type === '活动结束前') return !ended;
    if (type === '活动区间外') return !active;
    return false;
  });
}

export class DailyActions {
  constructor(client, guard, logFn = (m) => console.log(m)) {
    this.client = client;
    this.guard = guard;
    this.log = logFn;
    this.doneDates = new Map();
    this.lastEmailCheckAt = 0;
    this.lastCharityGiftCheckAt = 0;
    this.lastCompanionGiftCheckAt = 0;
    this.lastCollectionGiftBuyAt = 0;
    this.lastCollectionGiftOpenAt = 0;
    this.lastIllustratedCheckAt = 0;
    this.lastSolarCheckAt = 0;
    this.lastMysteryCheckAt = 0;
    this.lastRareShopCheckAt = 0;
    this.lastMysteryBoughtKey = '';
    this.activityWindows = new Map();
    this.activityWindowsLoadedAt = 0;
    this.activityWindowsLoaded = false;
  }

  isDoneToday(key) {
    return this.doneDates.get(key) === todayKey();
  }

  markDoneToday(key) {
    this.doneDates.set(key, todayKey());
  }

  markIllustratedPending() {
    this.lastIllustratedCheckAt = 0;
  }

  async runRoutine() {
    if (CONFIG.farm.autoSell) {
      await this.sellAllFruits().catch((e) => this.log(`仓库出售失败: ${e.message}`, 'WARN'));
    }
    if (CONFIG.farm.autoOpenFertilizerPacks) {
      await this.openFertilizerPacks().catch((e) => this.log(`开启化肥礼包失败: ${e.message}`, 'WARN'));
    }
    await this.openCharitySettlementGifts().catch((e) => this.log(`开启公益结算礼包失败: ${e.message}`, 'WARN'));
    await this.openCompanionGifts().catch((e) => this.log(`开启同气连枝礼包失败: ${e.message}`, 'WARN'));
    if (CONFIG.farm.autoTask) {
      await this.claimTasks().catch((e) => this.log(`领取任务失败: ${e.message}`, 'WARN'));
    }
    if (CONFIG.farm.autoEmail && Date.now() - this.lastEmailCheckAt >= PERIODIC_CHECK_MS) {
      await this.claimEmails().catch((e) => this.log(`领取邮箱失败: ${e.message}`, 'WARN'));
    }
    if (CONFIG.farm.autoFreeGifts) {
      if (!this.isDoneToday('mall_free')) {
        await this.claimMallFreeGifts().catch((e) => this.log(`商城免费礼包失败: ${e.message}`, 'WARN'));
      }
      if (!this.isDoneToday('qqvip')) {
        await this.claimQQVipGift().catch((e) => this.log(`QQ会员礼包失败: ${e.message}`, 'WARN'));
      }
      if (!this.isDoneToday('monthcard')) {
        await this.claimMonthCard().catch((e) => this.log(`月卡礼包失败: ${e.message}`, 'WARN'));
      }
      if (!this.isDoneToday('share')) {
        await this.claimDailyShare().catch((e) => this.log(`每日分享礼包失败: ${e.message}`, 'WARN'));
      }
      await this.runSolarCalendar().catch((e) => this.log(`节气日历检查失败: ${e.message}`, 'WARN'));
    }
    let boughtCollectionGifts = 0;
    if (CONFIG.farm.autoBuyGoldBeanCollectionGift) {
      boughtCollectionGifts = await this.buyGoldBeanCollectionGifts().catch((e) => {
        this.log(`购买金豆豆藏品礼包失败: ${e.message}`, 'WARN');
        return 0;
      });
    }
    if (CONFIG.farm.autoOpenGoldBeanCollectionGift) {
      await this.openGoldBeanCollectionGifts(boughtCollectionGifts > 0).catch((e) =>
        this.log(`开启金豆豆藏品礼包失败: ${e.message}`, 'WARN')
      );
    }
    if (CONFIG.farm.autoBuySeed) {
      await this.runMysteryShop().catch((e) => this.log(`神秘商人检查失败: ${e.message}`, 'WARN'));
      await this.runRareShop().catch((e) => this.log(`稀有商店检查失败: ${e.message}`, 'WARN'));
    }
  }

  async getSellConditionContext() {
    const now = Date.now();
    const nowSec = this.client.getServerTimeSec ? this.client.getServerTimeSec() : Math.floor(now / 1000);
    const fresh = this.activityWindowsLoaded && now - this.activityWindowsLoadedAt < ACTIVITY_WINDOWS_TTL_MS;
    if (!fresh) {
      try {
        const reply = await this.client.call(ACTIVITY_SVC, 'List', { game_scene_id: 1 }, 10000, {
          reqType: 'gamepb.activitypb.ActivityListRequest',
          respType: 'gamepb.activitypb.ActivityListReply',
        });
        const nextWindows = new Map();
        for (const row of reply?.activity_windows || []) {
          const id = String(Number(row?.id || 0) || '').trim();
          if (!id) continue;
          nextWindows.set(id, {
            id,
            name: String(row?.name || ''),
            beginTime: Number(row?.begin_time || 0),
            endTime: Number(row?.end_time || 0),
          });
        }
        if (nextWindows.size === 0) {
          const stack = [...(reply?.activities || [])];
          while (stack.length > 0) {
            const node = stack.pop();
            const act = node?.activity;
            const id = String(Number(act?.activity_id || 0) || '').trim();
            if (id) {
              nextWindows.set(id, {
                id,
                name: String(act?.name || ''),
                beginTime: Number(act?.begin_time || 0),
                endTime: Number(act?.end_time || 0),
              });
            }
            if (Array.isArray(node?.children)) stack.push(...node.children);
          }
        }
        if (nextWindows.size > 0) {
          this.activityWindows = nextWindows;
          this.activityWindowsLoaded = true;
          this.activityWindowsLoadedAt = now;
        }
      } catch {
        // 拉取失败时保持 activityWindowsLoaded 原状态，受活动条件限制的果实默认不误卖
      }
    }
    return {
      nowSec,
      activityWindows: this.activityWindows,
      activityWindowsLoaded: this.activityWindowsLoaded,
    };
  }

  async sellAllFruits() {
    const bag = await this.client.call(ITEM_SVC, 'Bag', {});
    const items = getBagItems(bag);
    const toSell = [];
    let sellCtx = null;

    for (const it of items) {
      const id = Number(it.id || 0);
      const count = Number(it.count || 0);
      if (id <= 0 || count <= 0 || id === 7001 || isLocked(it)) continue; // 7001=牧草保留
      if (!isFruitItemId(id)) continue;
      if (it.show?.restriction?.text) continue; // 服务端明确标注限售的条目直接跳过

      const info = getItemInfo(id);
      const hasNormalSells = Boolean(info?.sells && info.sells.trim());
      const hasCondSells = Boolean(info?.sell_cond && info?.cond_sells && info.cond_sells.trim());
      if (!hasNormalSells && hasCondSells) {
        if (!sellCtx) sellCtx = await this.getSellConditionContext();
        const expireTime = Number(it.expire_time || 0);
        if (!isSellConditionSatisfied(info.sell_cond, { ...sellCtx, expireTime })) {
          continue;
        }
      }
      const hasProtocolPrice = Number(it.show?.sell_price?.id || 0) > 0 && Number(it.show?.sell_price?.count || 0) > 0;
      if (info && !hasProtocolPrice && !hasNormalSells && !hasCondSells) continue;

      const payload = { id, count };
      const uidStr = it.uid != null ? String(it.uid).trim() : '';
      if (uidStr && uidStr !== '0') payload.uid = uidStr;
      toSell.push({ payload, label: `${getFruitName(id)}x${count}` });
    }

    if (toSell.length === 0) return 0;

    let soldCount = 0;
    const soldNames = [];
    for (let i = 0; i < toSell.length; i += 15) {
      const batch = toSell.slice(i, i + 15);
      await this.guard.waitAction();
      try {
        await this.client.call(ITEM_SVC, 'Sell', { items: batch.map((x) => x.payload) });
        soldCount += batch.length;
        soldNames.push(...batch.map((x) => x.label));
      } catch {
        for (const single of batch) {
          try {
            await this.client.call(ITEM_SVC, 'Sell', { items: [single.payload] });
            soldCount += 1;
            soldNames.push(single.label);
          } catch {
            // 跳过不可售条目
          }
        }
      }
    }

    if (soldCount > 0) {
      this.log(`[仓库] 自动出售果实: ${soldNames.join('、')}`);
    }
    return soldCount;
  }

  async openFertilizerPacks() {
    const bag = await this.client.call(ITEM_SVC, 'Bag', {});
    const items = getBagItems(bag);

    let normalHours = 0;
    let organicHours = 0;
    const packs = new Map();
    for (const it of items) {
      const id = Number(it.id || 0);
      const count = Number(it.count || 0);
      if (id === 1011) normalHours = count / 3600;
      else if (id === 1012) organicHours = count / 3600;
      else if (count > 0 && !isLocked(it) && FERTILIZER_PACK_IDS.has(id)) {
        packs.set(id, (packs.get(id) || 0) + count);
      }
    }

    if (packs.size === 0) return 0;

    let opened = 0;
    for (const [id, rawCount] of packs.entries()) {
      let useCount = rawCount;
      if (NORMAL_FERT_HOURS.has(id)) {
        if (normalHours >= CONTAINER_LIMIT_HOURS) continue;
        useCount = Math.min(rawCount, Math.floor((CONTAINER_LIMIT_HOURS - normalHours) / NORMAL_FERT_HOURS.get(id)));
      } else if (ORGANIC_FERT_HOURS.has(id)) {
        if (organicHours >= CONTAINER_LIMIT_HOURS) continue;
        useCount = Math.min(rawCount, Math.floor((CONTAINER_LIMIT_HOURS - organicHours) / ORGANIC_FERT_HOURS.get(id)));
      }
      if (useCount <= 0) continue;

      await this.guard.waitAction();
      try {
        await this.client.call(ITEM_SVC, 'BatchUse', {
          items: [{ id, count: useCount, uid: 0 }],
        });
        opened += useCount;
      } catch {
        // 容器已满或不可用时跳过
      }
    }

    if (opened > 0) {
      this.log(`[仓库] 自动开启化肥礼包/道具 x${opened}`);
    }
    return opened;
  }

  async openCharitySettlementGifts() {
    const now = Date.now();
    if (now - this.lastCharityGiftCheckAt < CHARITY_GIFT_COOLDOWN_MS) return 0;
    this.lastCharityGiftCheckAt = now;

    const bag = await this.client.call(ITEM_SVC, 'Bag', {});
    const gifts = getBagItems(bag).filter(
      (it) => Number(it?.id || 0) === CHARITY_SETTLEMENT_GIFT_ID && !isLocked(it) && Number(it?.count || 0) > 0
    );
    if (gifts.length === 0) return 0;

    let opened = 0;
    for (const it of gifts) {
      const count = Math.max(1, Number(it.count || 0));
      await this.guard.waitAction();
      try {
        const itemPayload = { id: CHARITY_SETTLEMENT_GIFT_ID, count };
        const uidStr = it.uid != null ? String(it.uid).trim() : '';
        if (uidStr && uidStr !== '0') itemPayload.uid = uidStr;
        await this.client.call(ITEM_SVC, 'Use', { item: itemPayload });
        opened += count;
      } catch {
        // 背包变化或暂不可用时下次再试
      }
    }
    if (opened > 0) {
      this.log(`[仓库] 自动开启公益小红花结算礼包 x${opened}`);
    }
    return opened;
  }

  async openCompanionGifts() {
    const now = Date.now();
    if (now - this.lastCompanionGiftCheckAt < CHARITY_GIFT_COOLDOWN_MS) return 0;
    this.lastCompanionGiftCheckAt = now;

    const bag = await this.client.call(ITEM_SVC, 'Bag', {});
    const gifts = getBagItems(bag).filter(
      (it) => Number(it?.id || 0) === COMPANION_GIFT_ID && !isLocked(it) && Number(it?.count || 0) > 0
    );
    if (gifts.length === 0) return 0;

    let opened = 0;
    for (const it of gifts) {
      const count = Math.max(1, Number(it.count || 0));
      await this.guard.waitAction();
      try {
        const itemPayload = { id: COMPANION_GIFT_ID, count };
        const uidStr = it.uid != null ? String(it.uid).trim() : '';
        if (uidStr && uidStr !== '0') itemPayload.uid = uidStr;
        await this.client.call(ITEM_SVC, 'Use', { item: itemPayload });
        opened += count;
      } catch {
        // 背包变化或暂不可用时下次再试
      }
    }
    if (opened > 0) {
      this.log(`[仓库] 自动开启同气连枝礼包 x${opened}`);
    }
    return opened;
  }

  async claimTasks() {
    const reply = await this.client.call(TASK_SVC, 'TaskInfo', {});
    const ti = reply?.task_info;
    if (!ti) return 0;

    const allTasks = [
      ...(ti.tasks || []),
      ...(ti.growth_tasks || []),
      ...(ti.daily_tasks || []),
    ];
    // 跳过牧场(4~6)与餐厅(7~9)跨空间任务，交由各自场景模块独立领取
    const CROSS_SCENE_TASK_TYPES = new Set([4, 5, 6, 7, 8, 9]);
    const seen = new Set();
    let claimed = 0;

    for (const t of allTasks) {
      const id = Number(t?.id || 0);
      const taskType = Number(t?.task_type || 0);
      const total = Number(t?.total_progress || 0);
      const prog = Number(t?.progress || 0);
      if (id <= 0 || seen.has(id) || CROSS_SCENE_TASK_TYPES.has(taskType)) continue;
      seen.add(id);
      if (t.is_unlocked && !t.is_claimed && total > 0 && prog >= total) {
        await this.guard.waitAction();
        try {
          await this.client.call(TASK_SVC, 'ClaimTaskReward', {
            id,
            do_shared: Number(t.share_multiple || 0) > 1,
          });
          claimed += 1;
          this.log(`[任务] 已领取: ${t.desc || `任务#${id}`}`);
        } catch {
          // 跳过失败项
        }
      }
    }

    for (const active of ti.actives || []) {
      const pointIds = (active.rewards || [])
        .filter((r) => Number(r.status) === 2)
        .map((r) => Number(r.point_id))
        .filter((n) => n > 0);
      if (pointIds.length === 0) continue;
      await this.guard.waitAction();
      try {
        await this.client.call(TASK_SVC, 'ClaimDailyReward', {
          type: Number(active.type || 0),
          point_ids: pointIds,
        });
        claimed += pointIds.length;
        this.log(`[任务] 已领取活跃度奖励 x${pointIds.length}`);
      } catch {
        // 跳过
      }
    }

    if (Date.now() - this.lastIllustratedCheckAt >= ILLUSTRATED_CHECK_MS) {
      this.lastIllustratedCheckAt = Date.now();
      for (const type of [1, 2]) {
        try {
          const levelRep = await this.client.call(ILLUSTRATED_SVC, 'GetIllustratedLevelListV2', { type });
          const hasClaimable = (levelRep?.level_list || []).some((v) => v && v.can_claim && !v.claimed);
          if (!hasClaimable) continue;
          await this.guard.waitAction();
          const rep = await this.client.call(ILLUSTRATED_SVC, 'ClaimAllRewardsV2', { type });
          if (rep?.claimed_level_ids?.length > 0) {
            claimed += rep.claimed_level_ids.length;
            this.log(`[图鉴] 已领取${type === 1 ? '普通' : '变异'}图鉴等级奖励 x${rep.claimed_level_ids.length}`);
          }
        } catch {
          // 无可领图鉴奖励时静默
        }
      }
    }

    return claimed;
  }

  async claimEmails() {
    this.lastEmailCheckAt = Date.now();
    let totalClaimed = 0;
    for (const boxType of [1, 2]) {
      try {
        const list = await this.client.call(EMAIL_SVC, 'GetEmailList', { box_type: boxType });
        const claimable = (list?.emails || []).filter(
          (m) => m && m.id && m.has_reward === true && m.claimed !== true
        );
        if (claimable.length === 0) continue;
        await this.guard.waitAction();
        const ids = claimable.map((m) => String(m.id));
        try {
          await this.client.call(EMAIL_SVC, 'BatchClaimEmail', { box_type: boxType, email_ids: ids });
          totalClaimed += ids.length;
        } catch {
          for (const emailId of ids) {
            try {
              await this.client.call(EMAIL_SVC, 'ClaimEmail', { box_type: boxType, email_id: emailId });
              totalClaimed += 1;
            } catch {}
          }
        }
      } catch {}
    }
    if (totalClaimed > 0) this.log(`[邮箱] 已一键领取 ${totalClaimed} 封奖励邮件`);
    return totalClaimed;
  }

  async claimMallFreeGifts() {
    const reply = await this.client.call(MALL_SVC, 'GetMallListBySlotType', {
      slot_type: 1,
      is_manual_open: false,
      global_scene_id: 1,
    });
    const free = (reply?.goods_list || []).filter(
      (g) =>
        g &&
        g.is_free === true &&
        g.is_available === true &&
        !g.ad_only &&
        !g.share?.share_only &&
        Number(g.price?.count || 0) === 0 &&
        Number(g.goods_id || 0) > 0
    );
    let bought = 0;
    for (const g of free) {
      await this.guard.waitAction();
      try {
        await this.client.call(MALL_SVC, 'Purchase', {
          goods_id: Number(g.goods_id),
          count: 1,
        });
        bought += 1;
      } catch {}
    }
    this.markDoneToday('mall_free');
    if (bought > 0) this.log(`[福利] 已领取商城免费礼包 x${bought}`);
    return bought;
  }

  async buyGoldBeanCollectionGifts() {
    const now = Date.now();
    if (now - this.lastCollectionGiftBuyAt < PERIODIC_CHECK_MS) return 0;
    this.lastCollectionGiftBuyAt = now;

    const reply = await this.client.call(MALL_SVC, 'GetMallListBySlotType', {
      slot_type: LIMITED_MALL_SLOT_TYPE,
      is_manual_open: false,
      global_scene_id: 1,
    });
    const goodsList = Array.isArray(reply?.goods_list) ? reply.goods_list : [];
    const target = goodsList.find((g) => {
      if (!g) return false;
      const goodsId = Number(g.goods_id || 0);
      const hasGiftReward = (g.reward_items || []).some(
        (it) => Number(it?.id || 0) === GOLD_BEAN_COLLECTION_GIFT_ITEM_ID
      );
      return goodsId === GOLD_BEAN_COLLECTION_GOODS_ID || hasGiftReward;
    });
    if (!target) return 0;

    // 严格校验币种必须是金豆豆 (1005)，绝不触碰钻石 (1004) 或点券 (1002)
    if (Number(target.price?.id || 0) !== GOLD_BEAN_ITEM_ID) return 0;
    if (target.is_available !== true || target.is_owned || target.ad_only || target.share?.share_only) {
      return 0;
    }

    const limit = target.purchase_limit;
    const limitMax = Number(limit?.limit_count || 0);
    const boughtCount = Number(limit?.bought_count || 0);
    if (limitMax <= 0) return 0;
    const remaining = Math.max(0, limitMax - boughtCount);
    if (remaining <= 0) return 0;

    const nowSec = this.client.getServerTimeSec ? this.client.getServerTimeSec() : Math.floor(now / 1000);
    const promoActive =
      Number(target.discount_price || 0) > 0 &&
      Number(target.promotion_start_time || 0) <= nowSec &&
      nowSec < Number(target.promotion_end_time || 0);
    const unitPrice = promoActive ? Number(target.discount_price) : Number(target.price?.count || 0);
    if (unitPrice <= 0) return 0;

    const bag = await this.client.call(ITEM_SVC, 'Bag', {});
    const goldBeans = getBagItems(bag)
      .filter((it) => Number(it?.id || 0) === GOLD_BEAN_ITEM_ID && !isLocked(it))
      .reduce((sum, it) => sum + Math.max(0, Number(it?.count || 0)), 0);
    const maxByBeans = Math.floor(goldBeans / unitPrice);
    const toBuy = Math.min(remaining, maxByBeans);
    if (toBuy <= 0) return 0;

    await this.guard.waitAction();
    const res = await this.client.call(MALL_SVC, 'Purchase', {
      goods_id: Number(target.goods_id),
      count: toBuy,
    });
    if (res?.success !== true) return 0;

    const afterBought = Number(res?.purchase_limit?.bought_count || boughtCount + toBuy);
    const afterLimit = Number(res?.purchase_limit?.limit_count || limitMax);
    this.log(
      `[商城] 已用金豆豆(${toBuy * unitPrice})购买金豆豆藏品礼包 x${toBuy}（本周已购 ${afterBought}/${afterLimit}）`
    );
    return toBuy;
  }

  async openGoldBeanCollectionGifts(force = false) {
    const now = Date.now();
    if (!force && now - this.lastCollectionGiftOpenAt < PERIODIC_CHECK_MS) return 0;
    this.lastCollectionGiftOpenAt = now;

    const bag = await this.client.call(ITEM_SVC, 'Bag', {});
    const gifts = getBagItems(bag).filter(
      (it) =>
        Number(it?.id || 0) === GOLD_BEAN_COLLECTION_GIFT_ITEM_ID &&
        !isLocked(it) &&
        Number(it?.count || 0) > 0
    );
    if (gifts.length === 0) return 0;

    let opened = 0;
    for (const it of gifts) {
      const count = Math.max(1, Number(it.count || 0));
      await this.guard.waitAction();
      try {
        const itemPayload = { id: GOLD_BEAN_COLLECTION_GIFT_ITEM_ID, count };
        const uidStr = it.uid != null ? String(it.uid).trim() : '';
        if (uidStr && uidStr !== '0') itemPayload.uid = uidStr;
        await this.client.call(ITEM_SVC, 'Use', { item: itemPayload });
        opened += count;
      } catch {
        // 背包变化或暂不可用时下次再试
      }
    }
    if (opened > 0) {
      this.log(`[仓库] 自动开启金豆豆藏品礼包 x${opened}`);
    }
    return opened;
  }

  async claimQQVipGift() {
    try {
      const status = await this.client.call(QQVIP_SVC, 'GetQQVipRewardsStatus', {});
      if (status?.is_qq_vip) {
        const rewardTypes = (status.reward_statuses || [])
          .filter(
            (item) =>
              item?.is_enable === true &&
              (Number(item.type) === 1 ? status.can_claim === true : status.rewards_can_claim === true)
          )
          .map((item) => Number(item.reward_type))
          .filter((n) => n > 0);
        if (rewardTypes.length > 0) {
          await this.guard.waitAction();
          await this.client.call(QQVIP_SVC, 'ClaimQQVipRewards', {
            reward_types: [...new Set(rewardTypes)],
          });
          this.log('[福利] 已领取 QQ 会员每日礼包');
        }
      }
    } catch {
      // 非会员或已领取静默跳过
    }
    this.markDoneToday('qqvip');
  }

  async claimMonthCard() {
    try {
      const rep = await this.client.call(MALL_SVC, 'GetMonthCardInfos', {});
      const claimable = (rep?.infos || []).filter((x) => x && x.can_claim && Number(x.goods_id || 0) > 0);
      for (const info of claimable) {
        await this.guard.waitAction();
        try {
          await this.client.call(MALL_SVC, 'ClaimMonthCardReward', {
            goods_id: Number(info.goods_id),
          });
          this.log('[福利] 已领取月卡每日奖励');
        } catch {}
      }
    } catch {}
    this.markDoneToday('monthcard');
  }

  async claimDailyShare() {
    try {
      const check = await this.client.call(SHARE_SVC, 'CheckCanShare', {});
      if (check?.can_share) {
        await this.guard.waitAction();
        await this.client.call(SHARE_SVC, 'ReportShare', { share_id: 1, doc_id: 42 });
        await this.client.call(SHARE_SVC, 'ClaimShareReward', { share_id: 1 });
        this.log('[福利] 已领取每日分享礼包');
      }
    } catch {
      // 已领取或不可分享静默跳过
    }
    this.markDoneToday('share');
  }

  async runSolarCalendar() {
    const now = Date.now();
    if (now - this.lastSolarCheckAt < PERIODIC_CHECK_MS) return 0;
    this.lastSolarCheckAt = now;

    const cfg = loadSolarConfig();
    const reply = await this.client.call(SOLAR_SVC, 'GetSolarTermsV2', {});
    const serverTime = Number(reply?.server_time || 0);
    if (serverTime <= 0) return 0;

    let ops = 0;
    for (const ev of reply.events || []) {
      const id = Number(ev?.id || 0);
      const start = Number(ev?.open_start_time || 0);
      const end = Number(ev?.open_end_time || 0);
      const isOpen = Number(ev?.window_status) === 2 && serverTime >= start && serverTime <= end;
      if (!isOpen || id <= 0) continue;

      const meta = (cfg.events || []).find((x) => Number(x.id) === id);
      const name = meta?.name || `节令#${id}`;

      // 1) 节令直达奖励
      if (!ev.direct_claimed) {
        await this.guard.waitAction();
        try {
          await this.client.call(SOLAR_SVC, 'ClaimSolarTermsV2', { id });
          ops += 1;
          this.log(`[节气日历] 已领取「${name}」节令奖励`);
        } catch {}
      }

      // 2) 仅对官方已标注固定答案的节令自动答题，避免答错锁天
      const options = meta?.answer ? String(meta.answer).split(';') : [];
      const ansIdx = meta?.answer_index;
      const wrongOpts = (ev.wrong_options || []).map(Number);
      if (
        !ev.quiz_claimed &&
        !ev.quiz_wrong_today &&
        meta?.question &&
        Number.isInteger(ansIdx) &&
        ansIdx >= 0 &&
        ansIdx < options.length &&
        !wrongOpts.includes(ansIdx)
      ) {
        await this.guard.waitAction();
        try {
          await this.client.call(SOLAR_SVC, 'AnswerSolarTerms', { id, option_index: ansIdx });
          ops += 1;
          this.log(`[节气日历] 已完成「${name}」节令答题`);
        } catch {}
      }
    }

    // 3) 季度奖励
    for (const s of reply.seasons || []) {
      const id = Number(s?.id || 0);
      if (id <= 0 || !s.reward_claimable || s.reward_claimed || !(s.rewards?.length > 0)) continue;
      await this.guard.waitAction();
      try {
        await this.client.call(SOLAR_SVC, 'ClaimSolarSeason', { id });
        ops += 1;
        this.log(`[节气日历] 已领取季度奖励 #${id}`);
      } catch {}
    }

    return ops;
  }

  async runMysteryShop() {
    const now = Date.now();
    if (now - this.lastMysteryCheckAt < PERIODIC_CHECK_MS) return 0;
    this.lastMysteryCheckAt = now;

    const reply = await this.client.call(MYSTERY_SVC, 'GetActiveNPC', {});
    const npc = reply?.npc;
    if (!reply?.is_active || !npc || Number(npc.npc_id || 0) <= 0) return 0;

    // 严格只花金币 (1001)，绝不花点券/钻石/金豆豆
    if (Number(npc.currency_item_id || 0) !== GOLD_ITEM_ID) return 0;

    const rewardCount = Number(npc.reward_count || 0);
    const unitPrice = Number(npc.price || 0);
    const totalCost = unitPrice * rewardCount;
    if (rewardCount <= 0 || totalCost <= 0) return 0;

    const visitKey = `${Number(npc.npc_id)}:${Number(reply.active_time || 0)}`;
    if (this.lastMysteryBoughtKey === visitKey) return 0;

    const gold = Number(this.client.userInfo?.gold || 0);
    if (gold < totalCost) return 0;

    await this.guard.waitAction();
    await this.client.sendNoReply(MYSTERY_SVC, 'Buy', { npc_id: Number(npc.npc_id) });
    this.lastMysteryBoughtKey = visitKey;
    if (this.client.userInfo) {
      this.client.userInfo.gold = Math.max(0, gold - totalCost);
    }
    this.log(`[神秘商人] 已用金币(${totalCost})购买物品#${npc.reward_item_id} x${rewardCount}`);
    return 1;
  }

  async runRareShop() {
    const now = Date.now();
    if (now - this.lastRareShopCheckAt < PERIODIC_CHECK_MS) return 0;
    this.lastRareShopCheckAt = now;

    const reply = await this.client.call(SHOP_SVC, 'RefreshShopInfo', { shop_id: RARE_SHOP_ID });
    const source = Number(reply?.status || 0) || 1;
    let gold = Number(this.client.userInfo?.gold || 0);
    let bought = 0;

    for (const g of reply?.goods_list || []) {
      // 严格只买金币 (1001) 货架，绝不花钻石 (1004)
      if (Number(g?.price_id || 0) !== GOLD_ITEM_ID) continue;
      const remaining = Number(g?.item_count || 0);
      const unitPrice = Number(g?.price || 0);
      if (remaining <= 0 || unitPrice <= 0 || gold < unitPrice) continue;

      const count = Math.min(remaining, Math.floor(gold / unitPrice));
      if (count <= 0) continue;

      await this.guard.waitAction();
      try {
        await this.client.call(SHOP_SVC, 'RefreshShopBuy', {
          shop_id: RARE_SHOP_ID,
          source,
          index: Number(g.index || 0),
          count,
        });
        gold = Math.max(0, gold - unitPrice * count);
        if (this.client.userInfo) {
          this.client.userInfo.gold = gold;
        }
        bought += count;
        this.log(`[稀有商店] 已用金币购买 ${getSeedName(Number(g.item_id))} x${count}`);
      } catch (e) {
        this.log(`[稀有商店] 购买跳过(物品#${g.item_id}): ${e.message}`, 'WARN');
      }
    }

    return bought;
  }
}
