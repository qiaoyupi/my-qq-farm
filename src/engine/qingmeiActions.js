import { CONFIG } from '../../config.js';
import { getBagItems } from './farmActions.js';

const ACTIVITY_SVC = 'gamepb.activitypb.ActivityService';
const ITEM_SVC = 'gamepb.itempb.ItemService';
const SHARE_SVC = 'gamepb.sharepb.ShareService';

// 2026-12「琼酿换万金」活动常量（2026-12-18 14:00 ~ 2026-12-25 24:00）
export const QINGMEI_FRUIT_ITEM_ID = 40017; // 黑布林果实
const QINGMEI_GROUP_ACTIVITY_ID = 2026121700;
const QINGMEI_DAILY_SEED_ACTIVITY_ID = 2026121701;
const QINGMEI_BREW_ACTIVITY_ID = 2026121702;
const QINGMEI_ACTIVITY_IDS = new Set([
  QINGMEI_GROUP_ACTIVITY_ID,
  QINGMEI_DAILY_SEED_ACTIVITY_ID,
  QINGMEI_BREW_ACTIVITY_ID,
]);
const QINGMEI_DAILY_SEED_GRANT_ID = 5; // 每日 24 个黑布林种子 (20017)
const QINGMEI_SHARE_FIELD_1 = 32;
const QINGMEI_SHARE_FIELD_4 = 216;
const CHECK_INTERVAL_MS = 10 * 60 * 1000;
const INACTIVE_RECHECK_MS = 60 * 60 * 1000;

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

function idStr(v) {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

function isActivityInactiveError(err) {
  const msg = String(err?.message || '');
  return /活动已结束|活动未开启|活动不存在|活动参数错误|1034001|1034002|1034004/.test(msg);
}

export class QingMeiActions {
  constructor(client, guard, logFn = (m, l) => console.log(m)) {
    this.client = client;
    this.guard = guard;
    this.log = logFn;
    this.lastRunAt = 0;
    this.inactiveUntil = 0;
    this.inactiveLoggedDay = '';
    this.claimedSeedDay = '';
  }

  async operate(reqType, payload) {
    return this.client.call(ACTIVITY_SVC, 'Operate', payload, 10000, {
      reqType: `gamepb.activitypb.${reqType}`,
      respType: 'gamepb.activitypb.ActivityOperateReply',
    });
  }

  async isActivityActive() {
    try {
      const listRep = await this.client.call(ACTIVITY_SVC, 'ActivityList', { game_scene_id: 1 }, 10000, {
        reqType: 'gamepb.activitypb.ActivityListRequest',
        respType: 'gamepb.activitypb.ActivityListReply',
      });
      const nowSec = Math.floor(Date.now() / 1000);
      const windows = listRep?.activity_windows || [];
      if (windows.length > 0) {
        return windows.some((w) => {
          const id = num(w?.id);
          if (!QINGMEI_ACTIVITY_IDS.has(id)) return false;
          const begin = num(w?.begin_time);
          const end = num(w?.end_time);
          if (begin > 0 && nowSec < begin) return false;
          if (end > 0 && nowSec >= end) return false;
          return true;
        });
      }
      const activities = listRep?.activities || [];
      const stack = [...activities];
      while (stack.length > 0) {
        const node = stack.pop();
        const act = node?.activity;
        const id = num(act?.activity_id);
        if (QINGMEI_ACTIVITY_IDS.has(id)) {
          const begin = num(act?.begin_time);
          const end = num(act?.end_time);
          if ((begin <= 0 || nowSec >= begin) && (end <= 0 || nowSec < end)) {
            return true;
          }
        }
        if (Array.isArray(node?.children)) stack.push(...node.children);
      }
      return false;
    } catch {
      // ActivityList 异常时不误判结束，交由后续查询兜底
      return true;
    }
  }

  async runRoutine() {
    if (!CONFIG.farm.autoQingMei) return;
    const now = Date.now();
    if (now < this.inactiveUntil) return;
    if (now - this.lastRunAt < CHECK_INTERVAL_MS) return;
    this.lastRunAt = now;

    const active = await this.isActivityActive();
    if (!active) {
      this.inactiveUntil = now + INACTIVE_RECHECK_MS;
      const today = todayKey();
      if (this.inactiveLoggedDay !== today) {
        this.inactiveLoggedDay = today;
        this.log('[琼酿换万金] 当前不在活动时间窗口内，自动暂停检查');
      }
      return;
    }

    try {
      await this.claimDailySeedIfNeeded();
      await this.runBrewFlowIfReady();
    } catch (e) {
      if (isActivityInactiveError(e)) {
        this.inactiveUntil = now + INACTIVE_RECHECK_MS;
        const today = todayKey();
        if (this.inactiveLoggedDay !== today) {
          this.inactiveLoggedDay = today;
          this.log(`[琼酿换万金] 活动当前不可用（${e.message}），暂缓 1 小时后再检查`);
        }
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
    const maxRounds = Math.max(1, num(brew.max_rounds) || 3);
    const finished = Boolean(brew.finished);

    // 仅在尚未开始酿造 (baseGold <= 0) 时投入黑布林；已开始且 finished=true 时应直接结算，不能重复开酿
    if (baseGold <= 0) {
      const bag = await this.client.call(ITEM_SVC, 'Bag', {});
      const items = getBagItems(bag);
      const ingredients = [];
      let totalFruits = 0;

      for (const it of items) {
        const id = num(it?.id);
        const count = Math.trunc(num(it?.count));
        const uid = idStr(it?.uid);
        if (id !== QINGMEI_FRUIT_ITEM_ID || count <= 0 || !uid || uid === '0' || isLocked(it)) continue;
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

    // 未完成三轮时继续推进到第 3 轮
    let latestTotal = 0;
    let safety = maxRounds + 2;
    while (!finished && currentRound < maxRounds && safety-- > 0) {
      await this.guard.waitAction();
      const contRep = await this.operate('ContinueQingMeiBrewRequest', {
        activity_id: QINGMEI_BREW_ACTIVITY_ID,
        operate_type: 15,
        params: {},
      });
      const quote = contRep?.qingmei_quote || contRep?.data?.qingmei_quote;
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
