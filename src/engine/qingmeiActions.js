import { CONFIG } from '../../config.js';
import { getBagItems } from './farmActions.js';

const ACTIVITY_SVC = 'gamepb.activitypb.ActivityService';
const ITEM_SVC = 'gamepb.itempb.ItemService';
const SHARE_SVC = 'gamepb.sharepb.ShareService';

// 2026-12「琼酿换万金」活动常量（2026-12-18 14:00 ~ 2026-12-25 24:00）
export const QINGMEI_FRUIT_ITEM_ID = 40017; // 黑布林果实
const QINGMEI_DAILY_SEED_ACTIVITY_ID = 2026121701;
const QINGMEI_BREW_ACTIVITY_ID = 2026121702;
const QINGMEI_DAILY_SEED_GRANT_ID = 5; // 每日 24 个黑布林种子 (20017)
const QINGMEI_SHARE_FIELD_1 = 32;
const QINGMEI_SHARE_FIELD_4 = 216;
const CHECK_INTERVAL_MS = 10 * 60 * 1000;

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function isLocked(item) {
  return item?.locked === true || item?.locked === 1 || item?.locked === '1';
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function isActivityEndedError(err) {
  const msg = String(err?.message || '');
  return /活动已结束|活动未开启|活动不存在|1034001|1034002/.test(msg);
}

export class QingMeiActions {
  constructor(client, guard, logFn = (m, l) => console.log(m)) {
    this.client = client;
    this.guard = guard;
    this.log = logFn;
    this.lastRunAt = 0;
    this.claimedSeedDay = '';
    this.activityEnded = false;
  }

  async operate(reqType, payload) {
    return this.client.call(ACTIVITY_SVC, 'Operate', payload, 10000, {
      reqType: `gamepb.activitypb.${reqType}`,
      respType: 'gamepb.activitypb.ActivityOperateReply',
    });
  }

  async runRoutine() {
    if (!CONFIG.farm.autoQingMei || this.activityEnded) return;
    if (Date.now() - this.lastRunAt < CHECK_INTERVAL_MS) return;
    this.lastRunAt = Date.now();

    try {
      await this.claimDailySeedIfNeeded();
      await this.runBrewFlowIfReady();
    } catch (e) {
      if (isActivityEndedError(e)) {
        this.activityEnded = true;
        this.log('[琼酿换万金] 活动已结束，自动暂停检查');
        return;
      }
      this.log(`[琼酿换万金] 执行失败: ${e.message}`, 'WARN');
    }
  }

  async claimDailySeedIfNeeded() {
    const today = todayKey();
    if (this.claimedSeedDay === today) return;

    const queryRep = await this.operate('QueryActivityRequest', {
      activity_id: QINGMEI_DAILY_SEED_ACTIVITY_ID,
      operate_type: 7,
    });

    const dailyData = queryRep?.data?.qingmei_daily_seed;
    if (dailyData?.claimed === true) {
      this.claimedSeedDay = today;
      return;
    }

    const grantId = num(dailyData?.grant?.grant_id) || QINGMEI_DAILY_SEED_GRANT_ID;
    await this.guard.waitAction();
    try {
      const claimRep = await this.operate('ClaimQingMeiDailySeedRequest', {
        activity_id: QINGMEI_DAILY_SEED_ACTIVITY_ID,
        operate_type: 4,
        params: { grant_id: grantId },
      });
      this.claimedSeedDay = today;
      const count = (claimRep?.rewards || []).reduce((acc, it) => acc + num(it?.count), 0) || 24;
      this.log(`[琼酿换万金] 已领取今日黑布林种子 x${count}`);
    } catch (e) {
      if (/1034014|已领取|今日已领/.test(e.message)) {
        // 部分账号查询仍返回 claimed=false，1034014 视作今日已领
        this.claimedSeedDay = today;
        return;
      }
      throw e;
    }
  }

  async runBrewFlowIfReady() {
    const queryRep = await this.operate('QueryActivityRequest', {
      activity_id: QINGMEI_BREW_ACTIVITY_ID,
      operate_type: 7,
    });
    const brew = queryRep?.data?.qingmei_brew;
    if (!brew) return;

    let baseGold = num(brew.base_gold);
    let currentRound = num(brew.current_round);
    const maxRounds = num(brew.max_rounds) || 3;
    const finished = Boolean(brew.finished);

    // 未在酿造中（或上一轮已完成）时，检查背包是否有黑布林果实
    if (baseGold <= 0 || finished) {
      const bag = await this.client.call(ITEM_SVC, 'Bag', {});
      const items = getBagItems(bag);
      const ingredients = [];
      let totalFruits = 0;

      for (const it of items) {
        const id = num(it?.id);
        const count = num(it?.count);
        const uid = num(it?.uid);
        if (id !== QINGMEI_FRUIT_ITEM_ID || count <= 0 || isLocked(it)) continue;
        ingredients.push({ uid, count });
        totalFruits += count;
      }

      if (ingredients.length === 0 || totalFruits <= 0) return;

      await this.guard.waitAction();
      const startRep = await this.operate('StartQingMeiBrewRequest', {
        activity_id: QINGMEI_BREW_ACTIVITY_ID,
        operate_type: 14,
        params: { ingredients },
      });
      baseGold = num(startRep?.qingmei_brew_started?.base_gold) || 1;
      currentRound = 0;
      this.log(`[琼酿换万金] 已投入黑布林 x${totalFruits} 开始酿造`);
    }

    // 连续推进到第 3 轮（maxRounds）
    let latestTotal = 0;
    while (currentRound < maxRounds) {
      await this.guard.waitAction();
      const contRep = await this.operate('ContinueQingMeiBrewRequest', {
        activity_id: QINGMEI_BREW_ACTIVITY_ID,
        operate_type: 15,
        params: {},
      });
      const quote = contRep?.qingmei_quote;
      const nextRound = num(quote?.round);
      currentRound = nextRound > currentRound ? nextRound : currentRound + 1;
      latestTotal = num(quote?.total_gold) || latestTotal;
    }

    // 协议上报分享（不发真实 QQ 消息），再按 1.5 倍模式结算金豆豆
    await this.guard.waitAction();
    try {
      await this.client.call(SHARE_SVC, 'ReportShare', {
        field_1: QINGMEI_SHARE_FIELD_1,
        field_4: QINGMEI_SHARE_FIELD_4,
      });
    } catch {
      // 上报失败仍尝试结算
    }

    await this.guard.waitAction();
    const settleRep = await this.operate('SettleQingMeiBrewRequest', {
      activity_id: QINGMEI_BREW_ACTIVITY_ID,
      operate_type: 16,
      params: { settlement_mode: 2 },
    });

    const settlement = settleRep?.qingmei_settlement;
    const rewardCount = num(settlement?.reward?.count) || num(settlement?.total_gold) || latestTotal;
    this.log(`[琼酿换万金] 已 1.5 倍结算，获得金豆豆 x${rewardCount}`);
  }
}
