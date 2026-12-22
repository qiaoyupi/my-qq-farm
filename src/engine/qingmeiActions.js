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
  return /活动已结束|活动未开启|活动不存在|1034001|1034002/.test(msg);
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

  async operate(stepLabel, reqType, payload) {
    try {
      return await this.client.call(ACTIVITY_SVC, 'Operate', payload, 10000, {
        reqType: `gamepb.activitypb.${reqType}`,
        respType: 'gamepb.activitypb.ActivityOperateReply',
      });
    } catch (err) {
      const wrapped = new Error(`[${stepLabel} id=${payload?.activity_id} op=${payload?.operate_type}] ${err.message}`);
      wrapped.cause = err;
      throw wrapped;
    }
  }

  async isActivityActive() {
    try {
      // 原协议 RPC 方法名为 ActivityService.List（而非 ActivityList）
      const listRep = await this.client.call(ACTIVITY_SVC, 'List', { game_scene_id: 1 }, 10000, {
        reqType: 'gamepb.activitypb.ActivityListRequest',
        respType: 'gamepb.activitypb.ActivityListReply',
      });
      const nowSec = Math.floor(Date.now() / 1000);
      const windows = listRep?.activity_windows || [];
      if (windows.length > 0) {
        const matched = windows.filter((w) => {
          const id = num(w?.id);
          const name = String(w?.name || '');
          const isMatch = QINGMEI_ACTIVITY_IDS.has(id) || name.includes('琼酿');
          if (!isMatch) return false;
          const begin = num(w?.begin_time);
          const end = num(w?.end_time);
          if (begin > 0 && nowSec < begin) return false;
          if (end > 0 && nowSec >= end) return false;
          return true;
        });
        if (matched.length > 0) {
          const unknownIds = matched.map((w) => num(w?.id)).filter((id) => id > 0 && !QINGMEI_ACTIVITY_IDS.has(id));
          if (unknownIds.length > 0) {
            this.log(`[琼酿换万金] 检测到新的活动窗口 ID: ${unknownIds.join(', ')}`, 'WARN');
          }
          return true;
        }
        return false;
      }

      const activities = listRep?.activities || [];
      const stack = [...activities];
      while (stack.length > 0) {
        const node = stack.pop();
        const act = node?.activity;
        const id = num(act?.activity_id);
        const name = String(act?.name || '');
        if (QINGMEI_ACTIVITY_IDS.has(id) || name.includes('琼酿')) {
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
      // ActivityService.List 异常时不误判结束，交由后续查询兜底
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

    // 与原项目一致：领种子与酿造出售各自独立容错，日种子异常不阻断黑布林酿造
    try {
      await this.claimDailySeedIfNeeded();
    } catch (e) {
      if (isActivityInactiveError(e)) {
        this.inactiveUntil = now + INACTIVE_RECHECK_MS;
        this.log(`[琼酿换万金] 活动当前不可用（${e.message}），暂缓 1 小时后再检查`);
        return;
      }
      this.log(`[琼酿换万金] 领取今日种子失败: ${e.message}`, 'WARN');
    }

    try {
      await this.runBrewFlowIfReady();
    } catch (e) {
      if (isActivityInactiveError(e)) {
        this.inactiveUntil = now + INACTIVE_RECHECK_MS;
        this.log(`[琼酿换万金] 活动当前不可用（${e.message}），暂缓 1 小时后再检查`);
        return;
      }
      this.log(`[琼酿换万金] 酿造出售失败: ${e.message}`, 'WARN');
    }
  }

  async claimDailySeedIfNeeded() {
    const today = todayKey();
    if (this.claimedSeedDay === today) return;

    let dailyData = null;
    try {
      const queryRep = await this.operate('查询日种子', 'QueryActivityRequest', {
        activity_id: QINGMEI_DAILY_SEED_ACTIVITY_ID,
        operate_type: 7,
      });
      dailyData = queryRep?.data?.qingmei_daily_seed || null;
    } catch {
      // 与原项目一致：日种子查询异常时直接尝试领取，由服务端 1034014 兜底校验
    }

    if (dailyData?.claimed === true) {
      this.claimedSeedDay = today;
      return;
    }

    const grantId = num(dailyData?.grant?.grant_id) || QINGMEI_DAILY_SEED_GRANT_ID;
    await this.guard.waitAction();
    try {
      const claimRep = await this.operate('领取日种子', 'ClaimQingMeiDailySeedRequest', {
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
    const queryRep = await this.operate('查询酿造状态', 'QueryActivityRequest', {
      activity_id: QINGMEI_BREW_ACTIVITY_ID,
      operate_type: 7,
    });
    // proto3 中未开酿或已结算时服务端会省略空对象 qingmei_brew，与源站一致回退为空对象继续检查背包黑布林
    const brew = queryRep?.data?.qingmei_brew || {};

    let baseGold = num(brew.base_gold);
    let currentRound = num(brew.current_round);
    const maxRounds = Math.max(1, num(brew.max_rounds) || 3);
    let finished = Boolean(brew.finished);
    let hasQuote = Array.isArray(brew.quote_totals) && brew.quote_totals.length > 0;

    // 仅在尚未开始酿造 (baseGold <= 0) 时投入黑布林；已开始且 finished=true 时应直接结算，不能重复开酿
    if (baseGold <= 0) {
      const bag = await this.client.call(ITEM_SVC, 'Bag', {});
      const items = getBagItems(bag);
      const ingredients = [];
      const seenUids = new Set();
      let totalFruits = 0;

      for (const it of items) {
        const id = num(it?.id);
        const count = Math.trunc(num(it?.count));
        const uid = idStr(it?.uid);
        if (id !== QINGMEI_FRUIT_ITEM_ID || count <= 0 || !uid || uid === '0' || isLocked(it)) continue;
        if (seenUids.has(uid)) continue;
        seenUids.add(uid);
        ingredients.push({ uid, count });
        totalFruits += count;
      }

      if (ingredients.length === 0 || totalFruits <= 0) return;

      await this.guard.waitAction();
      const startRep = await this.operate('开始酿造', 'StartQingMeiBrewRequest', {
        activity_id: QINGMEI_BREW_ACTIVITY_ID,
        operate_type: 14,
        params: { ingredients },
      });
      const nextBrew = startRep?.data?.qingmei_brew;
      baseGold = num(startRep?.qingmei_brew_started?.base_gold) || num(nextBrew?.base_gold) || 1;
      currentRound = num(nextBrew?.current_round);
      // 关键修复：新开一局酿造后必须重置 finished，避免沿用上一局残留的 finished=true 跳过 3 轮直接结算导致 1034004
      finished = Boolean(nextBrew?.finished);
      hasQuote = Array.isArray(nextBrew?.quote_totals) && nextBrew.quote_totals.length > 0;
      this.log(`[琼酿换万金] 已投入黑布林 x${totalFruits} 开始酿造`);
    }

    // 未完成三轮时继续推进到第 3 轮
    let latestTotal = 0;
    let safety = maxRounds + 2;
    while (!finished && currentRound < maxRounds && safety-- > 0) {
      await this.guard.waitAction();
      const contRep = await this.operate(`推进第${currentRound + 1}轮酿造`, 'ContinueQingMeiBrewRequest', {
        activity_id: QINGMEI_BREW_ACTIVITY_ID,
        operate_type: 15,
        params: {},
      });
      const quote = contRep?.qingmei_quote || contRep?.data?.qingmei_quote;
      const nextRound = num(quote?.round);
      currentRound = nextRound > currentRound ? nextRound : currentRound + 1;
      latestTotal = num(quote?.total_gold) || latestTotal;
      hasQuote = true;
    }

    if (!finished && currentRound < maxRounds && !hasQuote) {
      throw new Error(`酿造轮次未就绪 (round=${currentRound}/${maxRounds})`);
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
    const settleRep = await this.operate('1.5倍结算', 'SettleQingMeiBrewRequest', {
      activity_id: QINGMEI_BREW_ACTIVITY_ID,
      operate_type: 16,
      params: { settlement_mode: 2 },
    });

    const settlement = settleRep?.qingmei_settlement;
    const rewardCount = num(settlement?.reward?.count) || num(settlement?.total_gold) || latestTotal;
    this.log(`[琼酿换万金] 已 1.5 倍结算，获得金豆豆 x${rewardCount}`);
  }
}
