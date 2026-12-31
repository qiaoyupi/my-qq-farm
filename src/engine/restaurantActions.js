import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../../config.js';
import { fetchFriends } from './friendList.js';

const RST_PKG = 'gamepb.restaurantpb';
const ITEM_SVC = 'gamepb.itempb.ItemService';
const TASK_SVC = 'gamepb.taskpb.TaskService';
const SHOP_SVC = 'gamepb.shoppb.ShopService';
const MALL_SVC = 'gamepb.mallpb.MallService';
const SHARE_SVC = 'gamepb.sharepb.ShareService';
const VISIT_SVC = 'gamepb.visitpb.VisitService';
const ACTIVITY_SVC = 'gamepb.activitypb.ActivityService';

const RESTAURANT_SHARE_ID = 204;
const RESTAURANT_SHARE_DOC_ID = 3001;
const VOUCHER_ID = 1002; // 点券（允许餐厅升级/扩建/装扮/换肤/购买家具，遵守保底）
const DIAMOND_ID = 1004; // 钻石（全局绝对禁止自动消耗）
const FOOD_COIN_ID = 1034; // 美食金币
const CHEF_VOUCHER_ID = 1036; // 厨神券（允许买礼包商店小份外卖 80041 与限时商店大麦 6021）
const BARLEY_ITEM_ID = 6021; // 大麦
const SMALL_TAKEOUT_ITEM_ID = 80041; // 小份外卖
const RESTAURANT_TAKEOUT_USE_CONFIG = { 80041: 27, 80042: 28, 80043: 29 };
const RESTAURANT_DECOR_USE_CONFIG = { 6021: 602106, 6022: 602206, 6023: 602306 };
const RESTAURANT_DECOR_NAMES = { 6021: '大麦', 6022: '满堂红', 6023: '彩蝶迎宾' };
const RESTAURANT_TRASH_ID = 390001; // 餐厅垃圾
const RESTAURANT_TRASH_USE_CONFIG_ID = 39000106;
const FORBIDDEN_CURRENCY_IDS = new Set([VOUCHER_ID, DIAMOND_ID]); // 常规操作绝不自动消耗点券/钻石（钻石 1004 全局绝对禁止）
const BUSY_PAUSE_MS = 30_000;
const BUSY_LOG_GAP_MS = 60_000;
const PLACEMENT_BACKOFF_MS = 10 * 60_000;
const DECOR_FULL_BACKOFF_MS = 10 * 60_000;
const HOST_TYPE_BOT = 1;
const STUDY_TUITION_DUE_CODE = 1054111;
const STUDY_BLOCK_MS = 6 * 60 * 60_000;
const STUDY_BUSY_COOLDOWN_MS = 30 * 60_000;
const WAGE_BLOCK_MS = 60 * 60_000;
const MAX_BUILD_ROUNDS = 6;
const MAX_ORDER_POLL_ROUNDS = 3;
const MAX_STUDY_SLOTS = 3;
const MAX_RECIPE_CANDIDATES_PER_ROUND = 2;
const MAX_RECIPE_TRIALS_PER_ROUND = 8;
const RECIPE_TRIAL_MAX_INGREDIENTS = 4;
const INVALID_TRIAL_COUNT_CODE = 1054209;

function parseIngredientIds(text) {
  if (!text) return [];
  const seen = new Set();
  const out = [];
  for (const part of String(text).split(';')) {
    const id = Number(part.trim());
    if (Number.isFinite(id) && id > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function sanitizeIngredientList(list, maxLen = RECIPE_TRIAL_MAX_INGREDIENTS) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const id = num(raw);
    if (id > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
      if (out.length >= maxLen) break;
    }
  }
  return out;
}

function comboKey(ids) {
  return [...ids].map((id) => num(id)).filter((id) => id > 0).sort((a, b) => a - b).join(',');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function num(v) {
  const n = Number(v && typeof v.toNumber === 'function' ? v.toNumber() : v);
  return Number.isFinite(n) ? n : 0;
}

function validInt64Id(v) {
  if (v == null) return '';
  if (typeof v === 'number' && !Number.isSafeInteger(v)) return '';
  const text = typeof v === 'object' && typeof v.toString === 'function' ? v.toString() : String(v);
  if (!/^[1-9][0-9]{0,18}$/.test(text)) return '';
  try {
    return BigInt(text) <= 9223372036854775807n ? text : '';
  } catch {
    return '';
  }
}

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function isBusyError(error) {
  const text = String(error?.message || error || '');
  return text.includes('1020002') || text.includes('网络繁忙') || text.includes('请稍候再试');
}

function isFriendRestaurantRefusedError(error) {
  const text = String(error?.message || error || '');
  return /1054003|1005030|1054102|1002002|1000020|餐厅未创建|非双方同玩好友|非双向好友|不是好友无法拜访|暂不支持进入餐厅|已拉黑/.test(text);
}

function isRecoverableStudyHostError(error) {
  const text = String(error?.message || error || '');
  return /1054101|1054106|1054108|偷师未开放/.test(text) || isFriendRestaurantRefusedError(error);
}

export function isBotAvatarUrl(url) {
  return /(?:^|\/)img_botHead\d*(?:[/.?]|$)/i.test(String(url || ''));
}

export function isBotFriend(friend) {
  return num(friend?.host_type) > 0 || isBotAvatarUrl(friend?.avatar_url);
}

export function extractStudyTaskTargets(tasks) {
  const targets = [];
  const seen = new Set();
  const dishEntries = [...TABLES.dishMap.entries()]
    .map(([id, dish]) => [String(dish?.name || ''), id])
    .filter(([name, id]) => name && id > 0)
    .sort((a, b) => b[0].length - a[0].length);

  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task || task.is_claimed || task.is_unlocked === false) continue;
    const target = num(task.total_progress);
    const progress = num(task.progress);
    if (target > 0 && progress >= target) continue;
    const desc = String(task.desc || '');
    if (!desc.includes('偷师')) continue;
    const tokens = (Array.isArray(task.params) ? task.params : [])
      .flatMap((v) => String(v).match(/\d+/g) || []);
    const recipeId = Number(tokens.find((v) => TABLES.dishMap.has(Number(v))) || 0)
      || Number(dishEntries.find(([name]) => desc.includes(name))?.[1] || 0);
    if (!Number.isSafeInteger(recipeId) || recipeId <= 0) continue;
    const fromDesc = desc.match(/好友\s*(?:GID|ID)?\s*[:：#]?\s*(\d{1,19})/i)?.[1] || '';
    const fromParams = tokens.find((v) =>
      validInt64Id(v) && Number(v) !== recipeId && !TABLES.dishMap.has(Number(v))
    ) || '';
    const gidStr = validInt64Id(fromDesc || fromParams);
    const gid = num(gidStr);
    if (!gid) continue;
    const key = `${gid}:${recipeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ gid, recipeId });
  }
  return targets;
}

function loadJson(relPath) {
  try {
    const full = path.resolve(process.cwd(), relPath);
    if (fs.existsSync(full)) return JSON.parse(fs.readFileSync(full, 'utf-8'));
  } catch {
    // ignore missing config
  }
  return [];
}

function loadRestaurantTables() {
  const dishes = loadJson('data/rstconfig/RSTRestaurantDish.json');
  const furniture = loadJson('data/rstconfig/RSTRestaurantFurniture.json');
  const furnitureSkins = loadJson('data/rstconfig/RSTRestaurantFurnitureSkin.json');
  const furnitureLevels = loadJson('data/rstconfig/RSTRestaurantFurnitureLevel.json');
  const furnitureLevelNeeds = loadJson('data/rstconfig/RSTRestaurantFurnitureLevelNeed.json');
  const expansions = loadJson('data/rstconfig/RSTRestaurantExpansion.json');
  const layoutSchemes = loadJson('data/rstconfig/RSTRestaurantLayoutScheme.json');
  const shopGoods = loadJson('data/Goods.json');
  const itemUses = loadJson('data/ItemUseConfig.json');

  const furnitureBySkin = new Map();
  for (const row of furniture) {
    const skins = String(row?.default_skins || '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const skin of skins) {
      const skinId = Number(skin);
      if (Number.isFinite(skinId) && skinId > 0) {
        furnitureBySkin.set(skinId, row);
      }
    }
  }

  const skinsByFurniture = new Map();
  const skinMap = new Map();
  for (const skin of furnitureSkins) {
    if (!skin || skin.isDisabled) continue;
    const sid = num(skin.id);
    if (sid > 0) skinMap.set(sid, skin);
    const fid = num(skin.furniture_id);
    if (!fid) continue;
    if (!skinsByFurniture.has(fid)) skinsByFurniture.set(fid, []);
    skinsByFurniture.get(fid).push(skin);
  }

  return {
    dishMap: new Map(dishes.map((r) => [num(r.dish_id), r])),
    furnitureList: furniture,
    furnitureMap: new Map(furniture.map((r) => [num(r.id), r])),
    furnitureBySkin,
    skinsByFurniture,
    skinMap,
    shopGoodsMap: new Map(shopGoods.map((r) => [num(r.id), r])),
    furnitureLevels,
    furnitureLevelNeeds,
    expansionMap: new Map(expansions.map((r) => [num(r.times), r])),
    layoutSchemes,
    takeoutItemIds: new Set(
      itemUses
        .filter((r) => String(r.scene || '').includes('餐厅') && String(r.effect || '') === '餐厅外卖')
        .map((r) => num(r.item_id))
        .filter((id) => id > 0)
    ),
  };
}

const TABLES = loadRestaurantTables();

export function furnitureOf(itemId) {
  const id = num(itemId);
  if (!id) return null;
  return TABLES.furnitureMap.get(id) || TABLES.furnitureBySkin.get(id) || null;
}

export function furnitureSkinsOf(furnitureId) {
  return TABLES.skinsByFurniture.get(num(furnitureId)) || [];
}

export function shopGoodsOf(goodsId) {
  return TABLES.shopGoodsMap.get(num(goodsId)) || null;
}

export function shopGoodsByItemId(itemId, shopId = null) {
  const wanted = num(itemId);
  if (!wanted) return null;
  for (const goods of TABLES.shopGoodsMap.values()) {
    if (num(goods?.item_id) !== wanted) continue;
    if (shopId !== null && num(goods?.shop_id) !== num(shopId)) continue;
    return goods;
  }
  return null;
}

export function schemeTablePositions() {
  const seen = new Set();
  const out = [];
  for (const scheme of TABLES.layoutSchemes || []) {
    for (const part of String(scheme?.layout || '').split(';')) {
      const [token, x, y, direction] = part.split(':').map((v) => Number(v));
      if (token !== 1 || !Number.isFinite(x) || !Number.isFinite(y)) continue;
      const key = `${x}:${y}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ x, y, direction: Number.isFinite(direction) ? direction : 2 });
    }
  }
  return out.sort((a, b) => (a.x + a.y) - (b.x + b.y) || a.y - b.y || a.x - b.x);
}

function parseCosts(text) {
  if (!text) return [];
  return String(text)
    .split(';')
    .map((part) => part.split(':'))
    .map(([id, count]) => ({ id: Number(id), count: Number(count) }))
    .filter((r) => Number.isFinite(r.id) && r.id > 0 && Number.isFinite(r.count) && r.count > 0);
}

function hasForbiddenCost(costs) {
  return (costs || []).some((c) => FORBIDDEN_CURRENCY_IDS.has(num(c?.id ?? c?.item_id)));
}

function hasForbiddenDecorCost(costs) {
  return (costs || []).some((c) => num(c?.id ?? c?.item_id) === DIAMOND_ID);
}

function parseCondition(text) {
  const s = String(text || '');
  return {
    restaurantLevel: Number(s.match(/餐厅等级:(\d+)/)?.[1] || 0),
    decorLevel: Number(s.match(/餐厅装修等级:(\d+)/)?.[1] || 0),
  };
}

function conditionMet(cond, level, decorLevel) {
  const parsed = parseCondition(cond);
  return (!parsed.restaurantLevel || level >= parsed.restaurantLevel)
    && (!parsed.decorLevel || decorLevel >= parsed.decorLevel);
}

function dishCoinValue(dish) {
  const parsed = parseCosts(dish?.sell_price);
  const coin = parsed.find((c) => c.id === FOOD_COIN_ID)?.count;
  if (coin > 0) return coin;
  const direct = Number(dish?.sell_price);
  return Number.isFinite(direct) && direct > 0 ? direct : 0;
}

// 不限购商品的 protobuf wire 会省略 field 8 (is_available)，解码默认 false 不能当作不可购买
function isMallGoodsAvailable(g) {
  const limit = g?.purchase_limit;
  const limitType = num(limit?.limit_type);
  const limitCount = num(limit?.limit_count);
  const boughtCount = num(limit?.bought_count);
  if (limitCount > 0 && boughtCount >= limitCount) return false;
  const hasRestriction = limitType > 0 || limitCount > 0;
  if (g?.is_available === false && hasRestriction) return false;
  return true;
}

function getBagItems(bagReply) {
  return bagReply?.item_bag?.items || bagReply?.items || [];
}

function flattenActivityGroups(items) {
  const out = [];
  for (const item of items || []) {
    out.push(item);
    if (Array.isArray(item?.children)) out.push(...flattenActivityGroups(item.children));
  }
  return out;
}

const STAFF_ROLES = [1, 2, 3];

export function countRestaurantStoves(restaurant) {
  const furnitures = restaurant?.layout?.furnitures;
  if (!Array.isArray(furnitures) || !furnitures.length) return null;
  let count = 0;
  for (const item of furnitures) {
    const cfg = furnitureOf(item?.item_id);
    const idText = String(item?.item_id || '');
    if (cfg?.furniture_type === '灶台' || idText === '18020001' || idText.startsWith('18020001')) {
      count += 1;
    }
  }
  return count > 0 ? count : null;
}

export function computeStaffRoleTargets(worker, stoveCount) {
  const capacity = num(worker?.max_staffs);
  if (capacity <= 0 || !stoveCount || stoveCount <= 0) return null;
  const quotas = Array.isArray(worker?.quotas) ? worker.quotas : [];
  const quotaMax = (job) => {
    const row = quotas.find((q) => num(q?.job) === job);
    const raw = num(row?.max);
    return raw > 0 ? raw : 0;
  };
  const guardMax = quotaMax(3);
  const guardTarget = capacity >= 2 ? (guardMax > 0 ? Math.min(1, guardMax) : 1) : 0;
  const chefMax = quotaMax(1);
  let chefTarget = Math.min(stoveCount, Math.max(0, capacity - guardTarget));
  if (chefMax > 0) chefTarget = Math.min(chefTarget, chefMax);
  const waiterMax = quotaMax(2);
  let waiterTarget = Math.max(0, capacity - chefTarget - guardTarget);
  if (waiterMax > 0) waiterTarget = Math.min(waiterTarget, waiterMax);
  return { 1: chefTarget, 2: waiterTarget, 3: guardTarget, stoveCount };
}

function buffMatchesRole(buff, role) {
  if (num(buff?.type) <= 0) return false;
  const scopeRole = num(buff?.scope_role);
  const scopeKind = num(buff?.scope_kind);
  if (scopeKind === 1 || scopeRole === 0) return true;
  return scopeRole === role;
}

function buffIsRoleSpecific(buff, role) {
  const scopeRole = num(buff?.scope_role);
  const scopeKind = num(buff?.scope_kind);
  return scopeKind !== 1 && scopeRole > 0 && scopeRole === role;
}

function roleBuffScore(buffs, role) {
  let score = 0;
  for (const b of Array.isArray(buffs) ? buffs : []) {
    if (!buffIsRoleSpecific(b, role)) continue;
    const grade = Math.max(1, num(b?.grade) || 1);
    const effectValue = Math.max(0, num(b?.effect_value));
    score += grade * 1_000_000 + Math.min(effectValue, 999_999);
  }
  return score;
}

function collectActiveStaffBuffs(overview) {
  const active = new Map();
  const record = (buff) => {
    const type = num(buff?.type);
    if (type <= 0) return;
    const grade = Math.max(0, num(buff?.grade));
    const effectValue = Math.max(0, num(buff?.effect_value));
    const prev = active.get(type);
    if (!prev || grade > prev.grade || (grade === prev.grade && effectValue > prev.effectValue)) {
      active.set(type, { grade, effectValue });
    }
  };
  for (const b of overview?.active_buffs || []) record(b);
  for (const staff of overview?.employer_state?.staffs || []) {
    const role = num(staff?.job);
    for (const b of staff?.buffs || []) {
      if (buffMatchesRole(b, role)) record(b);
    }
  }
  return active;
}

function evaluateStaffBuffsForRole(buffs, role, activeByType) {
  let gradeGain = 0;
  let newTypeCount = 0;
  let peakGrade = 0;
  let exactRoleMatch = 0;
  let hasMatchingBuff = 0;
  let backupGrade = 0;
  for (const b of Array.isArray(buffs) ? buffs : []) {
    if (!buffMatchesRole(b, role)) continue;
    hasMatchingBuff = 1;
    const type = num(b?.type);
    const grade = Math.max(1, num(b?.grade) || 1);
    const effectValue = Math.max(0, num(b?.effect_value));
    if (grade > backupGrade) backupGrade = grade;
    const cur = activeByType.get(type);
    if (!cur) {
      gradeGain += grade;
      newTypeCount += 1;
      if (grade > peakGrade) peakGrade = grade;
      if (buffIsRoleSpecific(b, role)) exactRoleMatch = 1;
    } else if (grade > cur.grade) {
      gradeGain += grade - cur.grade;
      if (grade > peakGrade) peakGrade = grade;
      if (buffIsRoleSpecific(b, role)) exactRoleMatch = 1;
    } else if (grade === cur.grade && effectValue > cur.effectValue) {
      gradeGain += 0.5;
      if (grade > peakGrade) peakGrade = grade;
      if (buffIsRoleSpecific(b, role)) exactRoleMatch = 1;
    }
  }
  return { gradeGain, newTypeCount, peakGrade, exactRoleMatch, hasMatchingBuff, backupGrade };
}

export function planStaffRoleRebalance(worker, stoveCount) {
  const targets = computeStaffRoleTargets(worker, stoveCount);
  if (!targets) return [];
  const staffs = Array.isArray(worker?.staffs) ? worker.staffs : [];
  if (!staffs.length) return [];

  const counts = { 1: 0, 2: 0, 3: 0 };
  const items = [];
  for (const staff of staffs) {
    const role = num(staff?.job);
    if (!STAFF_ROLES.includes(role)) continue;
    counts[role] += 1;
    const employmentId = validInt64Id(staff?.employment_id);
    items.push({
      employmentId,
      name: String(staff?.profile?.name || `员工#${employmentId || role}`),
      original: role,
      assigned: role,
      movable: Boolean(employmentId) && staff?.can_change_job !== false,
      scores: {
        1: roleBuffScore(staff?.buffs, 1),
        2: roleBuffScore(staff?.buffs, 2),
        3: roleBuffScore(staff?.buffs, 3),
      },
    });
  }
  if (!items.some((item) => item.movable)) return [];
  const initialCounts = { ...counts };

  // 阶段 1：把超编岗位的员工调往有缺口的岗位
  for (let step = 0; step < 64; step++) {
    let best = null;
    for (const item of items) {
      if (!item.movable) continue;
      const from = item.assigned;
      if (counts[from] <= targets[from]) continue;
      for (const to of STAFF_ROLES) {
        if (to === from || counts[to] >= targets[to]) continue;
        const gain = item.scores[to] - item.scores[from];
        const deficit = targets[to] - counts[to];
        if (!best
          || gain > best.gain
          || (gain === best.gain && deficit > best.deficit)
          || (gain === best.gain && deficit === best.deficit && item.employmentId < best.item.employmentId)) {
          best = { item, from, to, gain, deficit };
        }
      }
    }
    if (!best) break;
    counts[best.from] -= 1;
    counts[best.to] += 1;
    best.item.assigned = best.to;
  }

  // 阶段 2：在不突破目标人数的前提下，通过单向调岗或两人互换让特长更对口
  const maxOpt = Math.max(64, items.length * items.length * 2);
  for (let step = 0; step < maxOpt; step++) {
    let bestMove = null;
    for (const item of items) {
      if (!item.movable) continue;
      const from = item.assigned;
      for (const to of STAFF_ROLES) {
        if (to === from || counts[to] >= targets[to]) continue;
        const gain = item.scores[to] - item.scores[from];
        if (gain > 0 && (!bestMove || gain > bestMove.gain
          || (gain === bestMove.gain && item.employmentId < bestMove.item.employmentId))) {
          bestMove = { item, from, to, gain };
        }
      }
    }
    let bestSwap = null;
    for (let i = 0; i < items.length; i++) {
      const a = items[i];
      if (!a.movable) continue;
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j];
        if (!b.movable || a.assigned === b.assigned) continue;
        const ra = a.assigned;
        const rb = b.assigned;
        const gain = (a.scores[rb] + b.scores[ra]) - (a.scores[ra] + b.scores[rb]);
        if (gain > 0 && (!bestSwap || gain > bestSwap.gain)) bestSwap = { a, b, gain };
      }
    }
    if (bestSwap && (!bestMove || bestSwap.gain > bestMove.gain)) {
      const ra = bestSwap.a.assigned;
      bestSwap.a.assigned = bestSwap.b.assigned;
      bestSwap.b.assigned = ra;
    } else if (bestMove) {
      counts[bestMove.from] -= 1;
      counts[bestMove.to] += 1;
      bestMove.item.assigned = bestMove.to;
    } else {
      break;
    }
  }

  const pending = items
    .filter((item) => item.movable && item.assigned !== item.original)
    .map((item) => ({ item, from: item.original, to: item.assigned }));
  if (!pending.length) return [];

  // 阶段 3：按配额模拟排序，避免先调入已满岗位再调出
  const quotas = Array.isArray(worker?.quotas) ? worker.quotas : [];
  const quotaMax = (job) => {
    const row = quotas.find((q) => num(q?.job) === job);
    const raw = num(row?.max);
    return raw > 0 ? raw : 0;
  };
  const sim = { ...initialCounts };
  const ordered = [];
  while (pending.length) {
    const idx = pending.findIndex((m) => {
      const max = quotaMax(m.to);
      return max === 0 || sim[m.to] < max;
    });
    if (idx < 0) break;
    const [move] = pending.splice(idx, 1);
    sim[move.from] -= 1;
    sim[move.to] += 1;
    ordered.push({
      employmentId: move.item.employmentId,
      name: move.item.name,
      from: move.from,
      to: move.to,
    });
  }
  return ordered;
}

export class RestaurantActions {
  constructor(client, guard, logFn = (m, lvl) => console.log(m)) {
    this.client = client;
    this.guard = guard;
    this.log = logFn;
    this.lastRunAt = 0;
    this.lastStatusLogAt = 0;
    this.lastStatusKey = '';
    this.busyUntil = 0;
    this.busyLoggedAt = 0;
    this.placementBlockedUntil = 0;
    this.failedPlacementSlots = new Map();
    this.blockedResearch = new Map();
    this.recipeTrials = new Map();
    this.studyBlocked = new Map();
    this.studyBusyUntil = 0;
    this.blockedTuitionDispatches = new Map();
    this.friendVisitBlocked = new Map();
    this.lastKnownLevel = 0;
    this.blockedShopGoods = new Map();
    this.blockedSkins = new Map();
    this.blockedMallGoods = new Map();
    this.blockedEventClaims = new Map();
    this.blockedWageIds = new Map();
    this.shareGiftDoneDate = '';
    this.shareGiftLastTryAt = 0;
    this.trashThrowDoneDate = '';
    this.decorFullUntil = 0;
    this.nextFriendIndex = 0;
    this.dailyQuotaPath = path.resolve(process.cwd(), 'data', '.restaurant-daily-quota.json');
    this.dailyQuota = this.loadDailyQuota();
  }

  loadDailyQuota() {
    const today = todayKey();
    if (process.env.DISABLE_FILE_LOG === '1') return { day: today, counts: {} };
    try {
      if (fs.existsSync(this.dailyQuotaPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.dailyQuotaPath, 'utf-8'));
        if (parsed && parsed.day === today && parsed.counts && typeof parsed.counts === 'object') {
          const counts = {};
          for (const [k, v] of Object.entries(parsed.counts)) {
            const n = Math.floor(Number(v));
            if (Number.isSafeInteger(n) && n >= 0) counts[k] = n;
          }
          return { day: today, counts };
        }
      }
    } catch {
      // 忽略损坏的配额缓存文件
    }
    return { day: today, counts: {} };
  }

  ensureDailyQuotaToday() {
    const today = todayKey();
    if (!this.dailyQuota || this.dailyQuota.day !== today) {
      this.dailyQuota = { day: today, counts: {} };
    }
  }

  getDailyQuotaCount(key) {
    this.ensureDailyQuotaToday();
    return Math.max(0, Number(this.dailyQuota.counts[key] || 0));
  }

  incDailyQuotaCount(key, delta = 1) {
    this.ensureDailyQuotaToday();
    this.dailyQuota.counts[key] = this.getDailyQuotaCount(key) + Math.max(0, Number(delta || 0));
    if (process.env.DISABLE_FILE_LOG === '1') return;
    try {
      const dir = path.dirname(this.dailyQuotaPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.dailyQuotaPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.dailyQuota, null, 2), 'utf-8');
      fs.renameSync(tmp, this.dailyQuotaPath);
    } catch {
      // 持久化失败不影响主流程
    }
  }

  isUnlocked() {
    return Array.isArray(this.client.unlockedSceneIds) && this.client.unlockedSceneIds.includes(3);
  }

  isBusyPaused() {
    return Date.now() < this.busyUntil;
  }

  noteError(label, error) {
    if (isBusyError(error)) {
      this.busyUntil = Math.max(this.busyUntil, Date.now() + BUSY_PAUSE_MS);
      if (Date.now() - this.busyLoggedAt >= BUSY_LOG_GAP_MS) {
        this.busyLoggedAt = Date.now();
        this.log('[餐厅] 游戏服务器繁忙，暂停餐厅操作', 'WARN');
      }
      return;
    }
    this.log(`[餐厅] ${label}失败: ${error?.message || error}`, 'WARN');
  }

  async rpc(service, method, payload = {}, reqType = null, respType = null) {
    const opts = {};
    if (reqType) opts.reqType = `${RST_PKG}.${reqType}`;
    if (respType) opts.respType = `${RST_PKG}.${respType}`;
    return this.client.call(`${RST_PKG}.${service}`, method, payload, 15000, opts);
  }

  // 参考 qq-farm-bot-li：访问好友餐厅操作前先 VisitService.EnterScene(scene=3)，结束后 LeaveScene（机器人好友携带 host_type=1）
  async withFriendRestaurant(hostGid, fn, hostType = 0) {
    const host = {
      host_gid: num(hostGid),
      global_scene_id: 3,
      ...(hostType > 0 ? { host_type: hostType } : {}),
    };
    await this.guard.waitAction();
    await this.client.call(VISIT_SVC, 'EnterScene', { ...host, reason: 2 });
    try {
      return await fn();
    } finally {
      if (typeof this.client.isConnected !== 'function' || this.client.isConnected()) {
        try {
          await this.client.call(VISIT_SVC, 'LeaveScene', host);
        } catch {
          // 离开好友场景失败不影响已完成操作
        }
      }
    }
  }

  async getBag() {
    return this.client.call(ITEM_SVC, 'Bag', {});
  }

  async getRestaurantBag() {
    try {
      const rep = await this.client.call(
        ITEM_SVC,
        'GetBag',
        { global_scene_id: 3 },
        10000,
        {
          reqType: 'gamepb.ranchpb.GetBagRequest',
          respType: 'gamepb.ranchpb.GetBagReply',
        }
      );
      const items = [...(rep?.physical_items || []), ...(rep?.virtual_items || [])];
      if (items.length > 0) return items;
    } catch {
      // 场景 3 背包失败时回退通用背包
    }
    const bag = await this.getBag();
    return getBagItems(bag);
  }

  async getItemBalance(itemId) {
    try {
      const bag = await this.getBag();
      return getBagItems(bag)
        .filter((it) => num(it?.id) === itemId)
        .reduce((sum, it) => sum + num(it?.count), 0);
    } catch {
      return 0;
    }
  }

  async getFilteredFriends() {
    const friends = await fetchFriends(this.client, 3, this.log);
    // 优先排列带有效 open_id 的好友，兼容 QQ 平台不误删无 open_id 好友
    return [...friends].sort((a, b) => {
      const aHas = String(a?.open_id || '').trim() ? 1 : 0;
      const bHas = String(b?.open_id || '').trim() ? 1 : 0;
      return bHas - aHas;
    });
  }

  // 1. 自动处理订单（下单 + 到期结账）
  async autoOrders(restaurant) {
    const now = this.client.getServerTimeMs ? this.client.getServerTimeMs() : Date.now();
    const open = restaurant?.open_orders || [];
    const orders = open
      .filter((r) => num(r.order_id) === 0 && num(r.place_id) > 0 && num(r.client_order_id) > 0)
      .map((r) => ({ place_id: num(r.place_id), client_order_id: num(r.client_order_id) }));
    const checkoutOrderIds = open
      .filter((r) => {
        const id = num(r.order_id);
        const checkoutAt = num(r.checkout_at_ms);
        return id > 0 && checkoutAt > 0 && checkoutAt <= now + 1000;
      })
      .map((r) => num(r.order_id));

    if (!orders.length && !checkoutOrderIds.length) return 0;
    await this.guard.waitAction();
    await this.rpc('RestaurantOrderService', 'ProcessOrders', {
      orders,
      checkout_order_ids: checkoutOrderIds,
      timestamp: now,
    });
    return orders.length + checkoutOrderIds.length;
  }

  async getRecipeOverview() {
    return this.rpc(
      'RestaurantRecipeService',
      'GetAllRecipeProgress',
      {},
      'GetAllRecipeProgressRequest',
      'RecipeProgressOverview'
    );
  }

  countEmptySlots(restaurant) {
    const slots = [
      ...(restaurant?.dish_slots?.main_slot || []),
      ...(restaurant?.dish_slots?.side_slot || []),
    ];
    return slots.filter((s) => s && s.unlocked !== false && num(s.slot_id) > 0 && num(s.dish_id) <= 0).length;
  }

  // 1.5 自动往已解锁的空槽位上架已掌握菜谱（recipe_state === 2）
  async autoListEmptySlots(restaurant, overviewInput = null) {
    const mainSlots = Array.isArray(restaurant?.dish_slots?.main_slot) ? restaurant.dish_slots.main_slot : [];
    const sideSlots = Array.isArray(restaurant?.dish_slots?.side_slot) ? restaurant.dish_slots.side_slot : [];
    const emptyMain = mainSlots.filter((s) => s && s.unlocked !== false && num(s.slot_id) > 0 && num(s.dish_id) <= 0);
    const emptySide = sideSlots.filter((s) => s && s.unlocked !== false && num(s.slot_id) > 0 && num(s.dish_id) <= 0);
    if (!emptyMain.length && !emptySide.length) return 0;

    const overview = overviewInput || (await this.getRecipeOverview());
    const rawRecipes = overview?.recipes || {};
    const recipes = Array.isArray(rawRecipes) ? rawRecipes : Object.values(rawRecipes);

    const usedDishIds = new Set(
      [...mainSlots, ...sideSlots].map((s) => num(s?.dish_id)).filter((id) => id > 0)
    );

    const pickCandidates = (targetType) => recipes
      .filter((row) => {
        if (!row) return false;
        const state = num(row.recipe_state);
        // 对齐 qq-farm-bot-li(6a9ef6e)：配餐无需研发，非等级不足(state !== 3)即可上架；主餐需已掌握(state === 2)
        return targetType === '配餐' ? state !== 3 : state === 2;
      })
      .map((row) => {
        const dishId = num(row.dish_id);
        const dish = TABLES.dishMap.get(dishId);
        return dish && dish.dish_type === targetType ? { dishId, dish } : null;
      })
      .filter(Boolean)
      .sort((a, b) => {
        const priceDiff = dishCoinValue(b.dish) - dishCoinValue(a.dish);
        if (priceDiff !== 0) return priceDiff;
        const expDiff = num(b.dish.exp) - num(a.dish.exp);
        if (expDiff !== 0) return expDiff;
        return b.dishId - a.dishId;
      });

    const mainCandidates = emptyMain.length ? pickCandidates('主餐') : [];
    const sideCandidates = emptySide.length ? pickCandidates('配餐') : [];

    let listed = 0;
    const fillSlots = async (slots, candidates, label) => {
      for (const slot of slots) {
        if (this.isBusyPaused()) break;
        const chosen = candidates.find((c) => !usedDishIds.has(c.dishId));
        if (!chosen) break;
        await this.guard.waitAction();
        try {
          const reply = await this.rpc('RestaurantRecipeService', 'ReplaceDish', {
            slot_id: num(slot.slot_id),
            dish_id: chosen.dishId,
          });
          usedDishIds.add(chosen.dishId);
          slot.dish_id = chosen.dishId;
          if (reply?.slot) {
            if (num(reply.slot.capacity) > 0) slot.capacity = num(reply.slot.capacity);
            slot.remaining = num(reply.slot.remaining);
          }
          listed += 1;
        } catch (e) {
          this.noteError(`自动上架 ${chosen.dish.name}`, e);
        }
      }
    };

    await fillSlots(emptyMain, mainCandidates, '主餐');
    await fillSlots(emptySide, sideCandidates, '配餐');
    return listed;
  }

  // 1.6 自动将主餐/配餐槽位中收益最低的菜品替换为更高收益/等级的已掌握菜品（直接替换最优，每类每轮最多换 1 处）
  async autoSelectBestDishes(restaurant, overviewInput = null) {
    const mainSlots = Array.isArray(restaurant?.dish_slots?.main_slot) ? restaurant.dish_slots.main_slot : [];
    const sideSlots = Array.isArray(restaurant?.dish_slots?.side_slot) ? restaurant.dish_slots.side_slot : [];
    const activeMain = mainSlots.filter((s) => s && s.unlocked !== false && num(s.slot_id) > 0 && num(s.dish_id) > 0);
    const activeSide = sideSlots.filter((s) => s && s.unlocked !== false && num(s.slot_id) > 0 && num(s.dish_id) > 0);
    if (!activeMain.length && !activeSide.length) return 0;

    const overview = overviewInput || (await this.getRecipeOverview());
    const rawRecipes = overview?.recipes || {};
    const recipes = Array.isArray(rawRecipes) ? rawRecipes : Object.values(rawRecipes);
    const restaurantLevel = num(restaurant?.profile?.level);

    const buildPool = (targetType) => recipes
      .filter((row) => {
        if (!row) return false;
        const state = num(row.recipe_state);
        return targetType === '配餐' ? state !== 3 : state === 2;
      })
      .map((row) => {
        const dishId = num(row.dish_id);
        const dish = TABLES.dishMap.get(dishId);
        if (!dish || dish.dish_type !== targetType) return null;
        const reqLevel = parseCondition(dish.cond).restaurantLevel;
        if (restaurantLevel > 0 && reqLevel > restaurantLevel) return null;
        return { dishId, dish, reqLevel, price: dishCoinValue(dish), exp: num(dish.exp) };
      })
      .filter(Boolean)
      .sort((a, b) =>
        (b.reqLevel - a.reqLevel)
        || (b.price - a.price)
        || (b.exp - a.exp)
        || (b.dishId - a.dishId)
      );

    let replaced = 0;
    const tryReplaceKind = async (slotsOfKind, targetType) => {
      if (!slotsOfKind.length || this.isBusyPaused()) return;
      const pool = buildPool(targetType);
      if (!pool.length) return;

      // 官方 ReplaceDish 优先替换同类型中售价最低（同价取经验最低）的菜品，每类每轮最多换 1 处
      const target = slotsOfKind.slice().sort((a, b) => {
        const da = TABLES.dishMap.get(num(a.dish_id));
        const db = TABLES.dishMap.get(num(b.dish_id));
        return (dishCoinValue(da) - dishCoinValue(db))
          || (num(da?.exp) - num(db?.exp))
          || (num(a.slot_id) - num(b.slot_id));
      })[0];
      if (!target) return;

      const assigned = new Set(slotsOfKind.map((s) => num(s.dish_id)).filter((id) => id > 0));
      const best = pool.find((c) => !assigned.has(c.dishId));
      if (!best) return;

      const curDishId = num(target.dish_id);
      const curDish = TABLES.dishMap.get(curDishId);
      const curReqLevel = curDish ? parseCondition(curDish.cond).restaurantLevel : -1;
      const curPrice = curDish ? dishCoinValue(curDish) : -1;
      const isStrictlyBetter =
        best.reqLevel > curReqLevel
        || (best.reqLevel === curReqLevel && best.price > curPrice);
      if (!isStrictlyBetter) return;


      await this.guard.waitAction();
      try {
        const reply = await this.rpc('RestaurantRecipeService', 'ReplaceDish', {
          slot_id: num(target.slot_id),
          dish_id: best.dishId,
        });
        target.dish_id = best.dishId;
        if (reply?.slot) {
          if (num(reply.slot.capacity) > 0) target.capacity = num(reply.slot.capacity);
          target.remaining = num(reply.slot.remaining);
        }
        replaced += 1;
      } catch (e) {
        this.noteError(`自动换菜 ${best.dish.name}`, e);
      }
    };

    await tryReplaceKind(activeMain, '主餐');
    await tryReplaceKind(activeSide, '配餐');
    return replaced;
  }

  // 2. 自动补货（对齐 qq-farm-bot-li 6e42242：服务端 RestockDish(all) 会报 1000020，直接逐槽位补货）
  async autoRestock(restaurant, thresholdPercent) {
    const slots = [
      ...(restaurant?.dish_slots?.main_slot || []),
      ...(restaurant?.dish_slots?.side_slot || []),
    ];
    const needSlots = slots.filter((slot) => {
      if (!slot || slot.unlocked === false || num(slot.dish_id) <= 0 || num(slot.slot_id) <= 0) return false;
      const capacity = num(slot.capacity);
      const remaining = num(slot.remaining);
      return capacity > 0 && remaining <= Math.ceil((capacity * thresholdPercent) / 100);
    });
    if (!needSlots.length || this.isBusyPaused()) return 0;

    let count = 0;
    for (const slot of needSlots) {
      if (this.isBusyPaused()) break;
      const capacity = num(slot.capacity);
      const remaining = num(slot.remaining);
      const need = Math.max(1, capacity - remaining);
      await this.guard.waitAction();
      try {
        await this.rpc('RestaurantRecipeService', 'RestockDish', {
          slot: { slot_id: num(slot.slot_id), dish_id: num(slot.dish_id), count: need },
        });
        count += 1;
      } catch (e) {
        this.noteError('补货', e);
      }
    }
    return count;
  }

  // 3. 自动试配并研发新菜谱（对齐 qq-farm-bot-li PR#68：TrialRecipe + 仅美食金币 RevealRecipe → ResearchRecipe，绝不花钻石 1004）
  async autoResearch(overviewInput = null, restaurantLevelInput = 0) {
    const overview = overviewInput || (await this.getRecipeOverview());
    const rawRecipes = overview?.recipes || {};
    const recipes = Array.isArray(rawRecipes) ? rawRecipes : Object.values(rawRecipes);
    if (recipes.some((r) => num(r?.recipe_state) === 4)) return '';

    const now = Date.now();
    const restaurantLevel = restaurantLevelInput > 0 ? restaurantLevelInput : this.lastKnownLevel;
    const candidates = recipes
      .filter((row) => row && num(row.recipe_state) === 1)
      .map((row) => {
        const dishId = num(row.dish_id);
        if (dishId <= 0 || (this.blockedResearch.get(dishId) || 0) > now) return null;
        const dish = TABLES.dishMap.get(dishId);
        if (!dish || dish.dish_type === '配餐') return null;
        const reqLevel = parseCondition(dish.cond).restaurantLevel;
        if (restaurantLevel > 0 && reqLevel > restaurantLevel) return null;
        return { row, dishId, dish, reqLevel };
      })
      .filter(Boolean)
      .sort((a, b) => {
        const ta = this.recipeTrials.get(a.dishId)?.lastTrialAt || 0;
        const tb = this.recipeTrials.get(b.dishId)?.lastTrialAt || 0;
        return (ta - tb) || (b.reqLevel - a.reqLevel) || (b.dishId - a.dishId);
      });
    if (!candidates.length) return '';

    let balance = await this.getItemBalance(FOOD_COIN_ID);
    const voucherSpendable = await this.getVoucherSpendable();
    let recipeCount = 0;
    let totalTrials = 0;

    for (const { row, dishId, dish } of candidates) {
      if (this.isBusyPaused() || recipeCount >= MAX_RECIPE_CANDIDATES_PER_ROUND || totalTrials >= MAX_RECIPE_TRIALS_PER_ROUND) break;
      const baseCosts = parseCosts(dish.research_cost);
      if (hasForbiddenDecorCost(baseCosts)) continue;
      const baseCoinCost = baseCosts.find((c) => c.id === FOOD_COIN_ID)?.count || 0;
      const baseVoucherCost = baseCosts.find((c) => c.id === VOUCHER_ID)?.count || 0;
      if (baseCoinCost > balance || baseVoucherCost > voucherSpendable) continue;

      const history = this.recipeTrials.get(dishId) || { failed: [], matches: [], known: null, requiredCount: 0, lastTrialAt: 0 };
      const pool = parseIngredientIds(dish.candidate_ingredients);
      const configCount = num(dish.ingredient_count);
      const serverHintAll = sanitizeIngredientList(row.trial_progress?.ingredient_ids, RECIPE_TRIAL_MAX_INGREDIENTS);
      if (!history.requiredCount && serverHintAll.length >= 1 && serverHintAll.length <= RECIPE_TRIAL_MAX_INGREDIENTS) {
        history.requiredCount = serverHintAll.length;
      }
      const isFailed = (ids) => {
        const k = comboKey(ids);
        return history.failed.some((f) => comboKey(f) === k);
      };

      // 可揭示提示时仅在提示费用严格为美食金币(1034)且余额充足时调用 RevealRecipe（绝不花点券/钻石）
      if (!history.known && row.trial_progress?.can_reveal === true && !this.isBusyPaused()) {
        const hintCosts = parseCosts(dish.hint_cost);
        const hintAllowed = hintCosts.every((c) => c.id === FOOD_COIN_ID);
        const hintCoinCost = hintCosts.find((c) => c.id === FOOD_COIN_ID)?.count || 0;
        if (hintAllowed && hintCoinCost <= balance) {
          await this.guard.waitAction();
          try {
            const revealReply = await this.rpc('RestaurantRecipeService', 'RevealRecipe', { dish_id: dishId });
            const revealed = sanitizeIngredientList(revealReply?.ingredient_ids, RECIPE_TRIAL_MAX_INGREDIENTS);
            if (revealed.length > 0) {
              history.known = revealed;
              history.requiredCount = revealed.length;
              balance = Math.max(0, balance - hintCoinCost);
              this.recipeTrials.set(dishId, history);
            }
          } catch (e) {
            if (isBusyError(e)) {
              this.noteError(`提示菜谱 ${dish.name}`, e);
              break;
            }
          }
        }
      }

      recipeCount += 1;
      const defaultProbe = (configCount >= 1 && configCount <= RECIPE_TRIAL_MAX_INGREDIENTS)
        ? configCount
        : RECIPE_TRIAL_MAX_INGREDIENTS;
      let probeCount = history.requiredCount || Math.min(defaultProbe, pool.length || defaultProbe);

      const pickNextCombo = (countOverride) => {
        const targetCount = Math.min(
          pool.length || RECIPE_TRIAL_MAX_INGREDIENTS,
          Math.max(1, countOverride || history.requiredCount || RECIPE_TRIAL_MAX_INGREDIENTS)
        );
        if (history.known && history.known.length > 0 && !isFailed(history.known)) return history.known;
        if (!countOverride && serverHintAll.length === targetCount && !isFailed(serverHintAll)) return serverHintAll;
        const maxFails = Math.max(4, Math.ceil(Math.max(1, pool.length) / Math.max(1, targetCount)) + 2);
        if (history.failed.length >= maxFails) return [];
        const triedSet = new Set(history.failed.flat());
        const matchList = history.matches.filter((id) => !pool.length || pool.includes(id));
        const fresh = pool.filter((id) => !triedSet.has(id) && !matchList.includes(id));
        const picked = sanitizeIngredientList([...matchList, ...fresh], targetCount);
        if (picked.length < targetCount) {
          for (const id of pool) {
            if (!picked.includes(id)) {
              picked.push(id);
              if (picked.length >= targetCount) break;
            }
          }
        }
        return picked.length === targetCount && !isFailed(picked) ? picked : [];
      };

      while (totalTrials < MAX_RECIPE_TRIALS_PER_ROUND && !this.isBusyPaused()) {
        const ingredientIds = pickNextCombo(history.requiredCount ? 0 : probeCount);
        if (!ingredientIds.length) break;

        totalTrials += 1;
        history.lastTrialAt = Date.now();
        this.recipeTrials.set(dishId, history);

        await this.guard.waitAction();
        try {
          const trialReply = await this.rpc('RestaurantRecipeService', 'TrialRecipe', {
            dish_id: dishId,
            ingredient_ids: ingredientIds,
          });
          const slotCount = Array.isArray(trialReply?.slots) && trialReply.slots.length > 0
            ? trialReply.slots.length
            : ingredientIds.length;
          if (slotCount >= 1 && slotCount <= RECIPE_TRIAL_MAX_INGREDIENTS) {
            history.requiredCount = slotCount;
          }

          if (!trialReply?.matched) {
            for (const slot of Array.isArray(trialReply?.slots) ? trialReply.slots : []) {
              const sid = num(slot?.ingredient_id);
              if (slot?.match === true && sid > 0 && !history.matches.includes(sid)) {
                history.matches.push(sid);
              }
            }
            history.failed.push(ingredientIds);
            this.recipeTrials.set(dishId, history);
            continue;
          }

          history.known = ingredientIds;
          this.recipeTrials.set(dishId, history);

          const actualCosts = Array.isArray(trialReply.research_cost) && trialReply.research_cost.length > 0
            ? trialReply.research_cost
              .map((c) => ({ id: num(c?.id ?? c?.item_id), count: num(c?.count) }))
              .filter((c) => c.id > 0 && c.count > 0)
            : baseCosts;
          if (hasForbiddenDecorCost(actualCosts)) break;
          const coinCost = actualCosts.find((c) => c.id === FOOD_COIN_ID)?.count || 0;
          const voucherCost = actualCosts.find((c) => c.id === VOUCHER_ID)?.count || 0;
          if (coinCost > balance || voucherCost > voucherSpendable) break;

          await this.guard.waitAction();
          const reply = await this.rpc('RestaurantRecipeService', 'ResearchRecipe', { dish_id: dishId });
          const newState = num(reply?.recipe?.recipe_state);
          if (newState === 2 || newState === 4) {
            this.recipeTrials.delete(dishId);
            this.log(`[餐厅] 开始研发新菜谱：${dish.name}`);
            return dish.name;
          }
          break;
        } catch (e) {
          if (isBusyError(e)) {
            this.noteError(`研发 ${dish.name}`, e);
            return '';
          }
          const msg = String(e?.message || e || '');
          // 低/中等级菜品可能只需 2~3 种食材；遇到 1054209 自动递减数量重探，不计入失败组合
          if ((msg.includes(String(INVALID_TRIAL_COUNT_CODE)) || msg.includes('试配食材种类数错误')) && !history.requiredCount && probeCount > 1) {
            probeCount -= 1;
            continue;
          }
          if (msg.includes('1054208') || msg.includes('请先试配成功') || msg.includes(String(INVALID_TRIAL_COUNT_CODE)) || msg.includes('试配食材种类数错误')) {
            this.blockedResearch.set(dishId, now + 10 * 60_000);
            break;
          }
          this.blockedResearch.set(dishId, now + 10 * 60_000);
          this.noteError(`研发 ${dish.name}`, e);
          break;
        }
      }
    }
    return '';
  }

  // 4. 自动好友偷师（支持最多 3 个并发偷师位；先 RecallStudy，遇 1054111 仅自动结清美食金币 1034 学费，严禁花钻石 1004；支持机器人好友 host_type=1 与定向任务优先）
  async autoStudy(friendsInput = null, restaurantLevelInput = 0) {
    const dispatchReply = await this.rpc('RestaurantStudyService', 'GetStudyDispatches', {});
    const records = Array.isArray(dispatchReply?.records) ? dispatchReply.records : [];
    let foodCoinBalance = await this.getItemBalance(FOOD_COIN_ID);

    let recalledCount = 0;
    const recalledIds = new Set();
    const doneRecords = records.filter((r) => num(r.state) === 2).slice(0, MAX_STUDY_SLOTS);
    const doneIdSet = new Set(doneRecords.map((r) => validInt64Id(r.dispatch_id)).filter(Boolean));
    for (const cachedId of [...this.blockedTuitionDispatches.keys()]) {
      if (!doneIdSet.has(cachedId)) this.blockedTuitionDispatches.delete(cachedId);
    }

    const settleTuition = async (dispatchId, tuitionItem) => {
      const tuitionId = num(tuitionItem?.id);
      const tuitionCount = num(tuitionItem?.count);
      // 钻石(1004)/厨神券(1036)或未知报价学费绝不自动支付，记入阻塞缓存避免每轮重复刷屏
      if (tuitionId !== FOOD_COIN_ID || tuitionCount <= 0) {
        const reason = `偷师 #${dispatchId} 待缴学费为非美食金币或未返回金额，已跳过自动结清`;
        this.blockedTuitionDispatches.set(dispatchId, reason);
        this.log(`[餐厅] ${reason}`, 'WARN');
        return false;
      }
      // 美食金币余额不足时不永久阻塞，等余额足够后自动恢复
      if (tuitionCount > foodCoinBalance) {
        return false;
      }
      await this.guard.waitAction();
      try {
        await this.rpc('RestaurantStudyService', 'PayStudyTuition', { dispatch_id: dispatchId });
        foodCoinBalance = Math.max(0, foodCoinBalance - tuitionCount);
        this.blockedTuitionDispatches.delete(dispatchId);
        recalledIds.add(dispatchId);
        recalledCount += 1;
        return true;
      } catch (payErr) {
        if (!isBusyError(payErr)) {
          this.blockedTuitionDispatches.set(dispatchId, String(payErr?.message || payErr || '结清失败'));
        }
        this.noteError('结清偷师学费', payErr);
        return false;
      }
    };

    for (const done of doneRecords) {
      if (this.isBusyPaused()) break;
      const dispatchId = validInt64Id(done.dispatch_id);
      if (!dispatchId || this.blockedTuitionDispatches.has(dispatchId)) continue;
      if (num(done?.tuition?.id) > 0 && num(done?.tuition?.count) > 0) {
        await settleTuition(dispatchId, done.tuition);
        continue;
      }
      await this.guard.waitAction();
      try {
        await this.rpc('RestaurantStudyService', 'RecallStudy', { dispatch_id: dispatchId });
        this.blockedTuitionDispatches.delete(dispatchId);
        recalledIds.add(dispatchId);
        recalledCount += 1;
      } catch (e) {
        const msg = String(e?.message || e || '');
        if (msg.includes(String(STUDY_TUITION_DUE_CODE)) || msg.includes('有待缴学费')) {
          let liveTuition = done?.tuition;
          if (!(num(liveTuition?.id) > 0 && num(liveTuition?.count) > 0)) {
            try {
              const liveReply = await this.rpc('RestaurantStudyService', 'GetStudyDispatches', {});
              const liveMatch = (liveReply?.records || []).find((r) => validInt64Id(r?.dispatch_id) === dispatchId);
              liveTuition = liveMatch?.tuition || liveTuition;
            } catch {
              // 读取失败按未知学费处理
            }
          }
          await settleTuition(dispatchId, liveTuition);
          continue;
        }
        this.noteError('召回偷师', e);
      }
    }

    if (recalledCount > 0) {
      this.studyBusyUntil = 0;
    }

    const activeRecords = records.filter((r) => {
      const state = num(r.state);
      if (state !== 1 && state !== 2) return false;
      const dispatchId = validInt64Id(r.dispatch_id);
      return !(dispatchId && recalledIds.has(dispatchId));
    });
    let activeCount = activeRecords.length;
    const now = Date.now();
    if (activeCount >= MAX_STUDY_SLOTS || now < this.studyBusyUntil) {
      return recalledCount > 0 ? '完成偷师' : '';
    }

    const blockedDishIds = new Set();
    try {
      const overview = await this.getRecipeOverview();
      const rawRecipes = overview?.recipes || {};
      const recipeList = Array.isArray(rawRecipes) ? rawRecipes : Object.values(rawRecipes);
      for (const row of recipeList) {
        const did = num(row?.dish_id);
        const state = num(row?.recipe_state);
        // 仅允许未收录或未掌握(state === 1)的菜谱偷师；跳过已掌握(2)、等级不足(3)、研发中(4)
        if (did > 0 && state !== 1) blockedDishIds.add(did);
      }
    } catch {
      // 读取菜谱总览失败时仅按熟练度上限与等级兜底
    }

    // 读取未完成的定向偷师任务目标（机器人主机优先并携带 host_type=1）
    let taskTargets = [];
    try {
      const taskReply = await this.client.call(TASK_SVC, 'TaskInfo', { global_scene_id: 3 });
      const info = taskReply?.task_info;
      if (info) {
        taskTargets = extractStudyTaskTargets([
          ...(info.growth_tasks || []),
          ...(info.daily_tasks || []),
          ...(info.tasks || []),
        ]);
      }
    } catch {
      // 任务读取失败不影响正常好友偷师
    }

    const activeDishIds = new Set(activeRecords.map((r) => num(r.dish_id)).filter((id) => id > 0));
    const restaurantLevel = restaurantLevelInput > 0 ? restaurantLevelInput : this.lastKnownLevel;
    const friends = Array.isArray(friendsInput) ? friendsInput : await this.getFilteredFriends();
    const selfGid = num(this.client.gid);

    const hostQueue = [];
    const queuedGids = new Set();
    const enqueueHost = (hostGid, hostType, taskRecipeId = 0) => {
      if (!hostGid || hostGid === selfGid || queuedGids.has(hostGid)) return;
      if ((this.studyBlocked.get(hostGid) || 0) > now || (this.friendVisitBlocked.get(hostGid) || 0) > now) return;
      queuedGids.add(hostGid);
      hostQueue.push({ hostGid, hostType, taskRecipeId });
    };

    for (const target of taskTargets) {
      enqueueHost(target.gid, HOST_TYPE_BOT, target.recipeId);
    }
    for (const friend of friends) {
      if (!friend?.restaurant?.study?.can_study) continue;
      enqueueHost(num(friend.gid), isBotFriend(friend) ? HOST_TYPE_BOT : 0, 0);
    }
    for (const friend of friends) {
      if (!isBotFriend(friend)) continue;
      enqueueHost(num(friend.gid), HOST_TYPE_BOT, 0);
    }

    const dispatchedNames = [];
    for (const { hostGid, hostType, taskRecipeId } of hostQueue) {
      if (this.isBusyPaused() || activeCount >= MAX_STUDY_SLOTS) break;
      try {
        const result = await this.withFriendRestaurant(hostGid, async () => {
          await this.guard.waitAction();
          const candReply = await this.rpc('RestaurantStudyService', 'GetStudyCandidates', {
            host_gid: hostGid,
            ...(hostType > 0 ? { host_type: hostType } : {}),
          });
          const candidates = Array.isArray(candReply?.candidates) ? candReply.candidates : [];
          const cand = candidates
            .filter((r) => {
              const dishId = num(r.dish_id);
              if (dishId <= 0 || activeDishIds.has(dishId) || blockedDishIds.has(dishId)) return false;
              if (num(r.total_proficiency) >= num(r.proficiency_cap)) return false;
              const dish = TABLES.dishMap.get(dishId);
              if (restaurantLevel > 0 && dish) {
                const reqLevel = parseCondition(dish.cond).restaurantLevel;
                if (reqLevel > restaurantLevel) return false;
              }
              const tuition = r.preview?.max_tuition;
              const tuitionCount = num(tuition?.count);
              if (tuitionCount > 0) {
                const tuitionId = num(tuition?.id);
                if (tuitionId !== FOOD_COIN_ID || tuitionCount > foodCoinBalance) return false;
              }
              return true;
            })
            .sort((a, b) => {
              const aTask = taskRecipeId > 0 && num(a.dish_id) === taskRecipeId ? 1 : 0;
              const bTask = taskRecipeId > 0 && num(b.dish_id) === taskRecipeId ? 1 : 0;
              if (bTask !== aTask) return bTask - aTask;
              return (num(b.proficiency_cap) - num(b.total_proficiency)) -
                (num(a.proficiency_cap) - num(a.total_proficiency));
            })[0];
          if (!cand) return null;
          const dishId = num(cand.dish_id);
          const tuitionCost = num(cand.preview?.max_tuition?.count);
          await this.guard.waitAction();
          await this.rpc('RestaurantStudyService', 'DispatchStudy', {
            host_gid: hostGid,
            dish_id: dishId,
            ...(hostType > 0 ? { host_type: hostType } : {}),
          });
          return {
            dishId,
            tuitionCost,
            name: TABLES.dishMap.get(dishId)?.name || `菜品#${dishId}`,
          };
        }, hostType);
        if (!result) continue;
        activeCount += 1;
        activeDishIds.add(result.dishId);
        if (result.tuitionCost > 0) foodCoinBalance = Math.max(0, foodCoinBalance - result.tuitionCost);
        dispatchedNames.push(result.name);
      } catch (e) {
        const msg = String(e?.message || e || '');
        if (/1054105|正在其他好友家偷师/.test(msg)) {
          this.studyBusyUntil = Date.now() + STUDY_BUSY_COOLDOWN_MS;
          break;
        }
        if (isRecoverableStudyHostError(e)) {
          this.studyBlocked.set(hostGid, Date.now() + STUDY_BLOCK_MS);
          if (isFriendRestaurantRefusedError(e)) {
            this.friendVisitBlocked.set(hostGid, Date.now() + STUDY_BLOCK_MS);
          }
          continue;
        }
        this.noteError('偷师', e);
      }
    }
    if (dispatchedNames.length > 0) {
      return recalledCount > 0 ? `召回并续派 ${dispatchedNames.join('、')}` : dispatchedNames.join('、');
    }
    return recalledCount > 0 ? '完成偷师' : '';
  }

  // 5. 自动领取兼职工资 + 雇佣记录工资（逐条 ClaimWage + 1054321 静默冷却，使用 64 位整数字符串防精度丢失）
  async autoStaffClaim() {
    const now = Date.now();
    const nowMs = this.client.getServerTimeMs ? this.client.getServerTimeMs() : now;
    const toEndMs = (raw) => {
      const v = num(raw);
      return v > 0 ? (v < 100_000_000_000 ? v * 1000 : v) : 0;
    };

    const reply = await this.rpc(
      'RestaurantStaffService',
      'GetEmployOverview',
      {},
      'GetEmployOverviewRequest',
      'GetEmployOverviewResponse'
    );
    const active = reply?.employee_state?.active || [];
    const idSet = new Set();
    for (const r of active) {
      if (num(r?.status) !== 2) continue;
      const endMs = toEndMs(r?.end_at ?? r?.end_time);
      if (endMs > 0 && endMs > nowMs) continue;
      const id = validInt64Id(r?.employment_id);
      if (id && (this.blockedWageIds.get(id) || 0) <= now) idSet.add(id);
    }

    try {
      const recReply = await this.rpc(
        'RestaurantStaffService',
        'GetEmploymentRecords',
        {},
        'GetEmploymentRecordsRequest',
        'GetEmploymentRecordsResponse'
      );
      for (const r of recReply?.records || []) {
        if (num(r?.claimed_at) !== 0) continue;
        const rewards = Array.isArray(r?.claimable_rewards) ? r.claimable_rewards : [];
        if (!rewards.some((rw) => num(rw?.id) > 0 && num(rw?.count) > 0)) continue;
        const endMs = toEndMs(r?.end_at ?? r?.end_time);
        if (endMs <= 0 || endMs > nowMs) continue;
        const id = validInt64Id(r?.employment_id);
        if (id && (this.blockedWageIds.get(id) || 0) <= now) idSet.add(id);
      }
    } catch (e) {
      this.noteError('读取雇佣记录', e);
    }

    const wageIds = [...idSet];
    if (wageIds.length === 0) return 0;

    let claimed = 0;
    for (const id of wageIds) {
      if (this.isBusyPaused()) break;
      await this.guard.waitAction();
      try {
        await this.rpc(
          'RestaurantStaffService',
          'ClaimWage',
          { employment_ids: [id] },
          'ClaimWageRequest',
          'ClaimWageResponse'
        );
        claimed += 1;
      } catch (e) {
        const msg = String(e?.message || e || '');
        if (/1054321|无待领工资/.test(msg)) {
          this.blockedWageIds.set(id, Date.now() + WAGE_BLOCK_MS);
          continue;
        }
        this.noteError('领兼职工资', e);
      }
    }
    return claimed;
  }

  // 5.5 清理自家餐厅垃圾与社交道具
  async autoCleanOwn(restaurant) {
    let cleaned = 0;
    const trashes = restaurant?.social?.trashes || [];
    const trashIds = trashes.map((t) => num(t?.trash_id)).filter((id) => id > 0);
    if (trashIds.length > 0 && restaurant?.social?.can_clean_trash !== false) {
      await this.guard.waitAction();
      try {
        await this.rpc('RestaurantSocialService', 'CleanTrash', {
          host_gid: num(this.client.gid),
          trash_ids: trashIds,
        });
        cleaned += trashIds.length;
      } catch (e) {
        this.noteError('清理自家垃圾', e);
      }
    }

    const socialItems = restaurant?.social?.social_items || [];
    const nowMs = this.client.getServerTimeMs ? this.client.getServerTimeMs() : Date.now();
    const instanceIds = socialItems
      .filter((s) => {
        if (!s || num(s.instance_id) <= 0) return false;
        // 摆花类正向装饰（大麦 6021 / 满堂红 6022 / 彩蝶迎宾 6023）在有效期内绝不清理，避免刚摆完下一轮又被清掉循环白烧库存
        if (RESTAURANT_DECOR_USE_CONFIG[num(s.item_id)]) {
          const rawExp = num(s.expires_at);
          if (rawExp <= 0) return false;
          const expMs = rawExp < 100_000_000_000 ? rawExp * 1000 : rawExp;
          return expMs <= nowMs;
        }
        return true;
      })
      .map((s) => num(s.instance_id));
    if (instanceIds.length > 0 && !this.isBusyPaused()) {
      await this.guard.waitAction();
      try {
        await this.rpc('RestaurantSocialService', 'CleanSocialItems', {
          instance_ids: instanceIds,
        });
        cleaned += instanceIds.length;
      } catch (e) {
        this.noteError('清理自家社交道具', e);
      }
    }
    return cleaned;
  }

  // 5.6 好友餐厅互动（蹭饭 + 帮清理垃圾 + 丢垃圾 390001，按摘要优先筛选并顺序轮转）
  async autoFriendSocial(friendsInput = null) {
    const friends = Array.isArray(friendsInput) ? friendsInput : await this.getFilteredFriends();
    const maxPerRound = Math.max(1, Number(CONFIG.farm.friendRestaurantMaxPerRound || 8));
    const now = Date.now();
    const today = todayKey();

    let trashStock = 0;
    let trashUid = '';
    if (this.trashThrowDoneDate !== today) {
      try {
        const bagItems = await this.getRestaurantBag();
        for (const it of bagItems) {
          if (num(it?.id) !== RESTAURANT_TRASH_ID || it?.locked || it?.is_locked) continue;
          const cnt = num(it?.count);
          if (cnt <= 0) continue;
          trashStock += cnt;
          const uidStr = it?.uid != null ? String(it.uid).trim() : '';
          if (!trashUid && uidStr && uidStr !== '0') trashUid = uidStr;
        }
      } catch {
        // 读取垃圾库存失败不影响蹭饭与帮清垃圾
      }
    }
    const canThrowTrash = trashStock > 0 && this.trashThrowDoneDate !== today;

    const priorityCandidates = [];
    const trashOnlyCandidates = [];
    for (const f of friends) {
      if (isBotFriend(f)) continue; // 巡查跳过系统机器人好友，避免以 host_type=0 触发 1000020
      const hostGid = num(f?.gid);
      if (!hostGid || hostGid === num(this.client.gid)) continue;
      if ((this.friendVisitBlocked.get(hostGid) || 0) > now) continue;
      const social = f?.restaurant?.social;
      if (social && (social.can_mooch || social.can_clean_trash)) {
        priorityCandidates.push(f);
      } else if (canThrowTrash && f?.restaurant) {
        trashOnlyCandidates.push(f);
      }
    }
    if (!priorityCandidates.length && !trashOnlyCandidates.length) {
      return { visited: 0, mooched: 0, helped: 0, trashed: 0 };
    }

    const rotateTake = (list, count) => {
      if (!list.length || count <= 0) return [];
      list.sort((a, b) => num(a.gid) - num(b.gid));
      const len = list.length;
      const start = ((this.nextFriendIndex % len) + len) % len;
      const rotated = [...list.slice(start), ...list.slice(0, start)];
      return rotated.slice(0, count);
    };
    const batch = rotateTake(priorityCandidates, maxPerRound);
    if (batch.length < maxPerRound && trashOnlyCandidates.length > 0) {
      batch.push(...rotateTake(trashOnlyCandidates, maxPerRound - batch.length));
    }
    const totalPool = priorityCandidates.length + trashOnlyCandidates.length;
    this.nextFriendIndex = (this.nextFriendIndex + batch.length) % Math.max(1, totalPool);

    let visited = 0;
    let mooched = 0;
    let helped = 0;
    let trashed = 0;
    let lastRemTimes = -1;

    for (const friend of batch) {
      if (this.isBusyPaused()) break;
      const hostGid = num(friend?.gid);
      const social = friend?.restaurant?.social;
      const shouldMooch = Boolean(social?.can_mooch);
      const shouldClean = Boolean(social?.can_clean_trash);
      const shouldThrow = trashStock > 0 && this.trashThrowDoneDate !== today;
      if (!shouldMooch && !shouldClean && !shouldThrow) continue;
      visited += 1;

      try {
        await this.withFriendRestaurant(hostGid, async () => {
          if (shouldMooch && !this.isBusyPaused()) {
            await this.guard.waitAction();
            try {
              await this.rpc('RestaurantSocialService', 'MoochDish', { host_gid: hostGid });
              mooched += 1;
            } catch (e) {
              this.noteError(`蹭饭(${friend.name || hostGid})`, e);
            }
          }

          if (shouldClean && !this.isBusyPaused()) {
            await this.guard.waitAction();
            try {
              const view = await this.rpc('RestaurantService', 'GetRestaurantVisitorView', {
                host_gid: hostGid,
                host_type: 0,
              });
              const trashIds = (view?.restaurant?.social?.trashes || [])
                .map((t) => num(t?.trash_id))
                .filter((id) => id > 0);
              if (trashIds.length > 0) {
                await this.guard.waitAction();
                await this.rpc('RestaurantSocialService', 'CleanTrash', {
                  host_gid: hostGid,
                  trash_ids: trashIds,
                });
                helped += 1;
              }
            } catch (e) {
              this.noteError(`帮清垃圾(${friend.name || hostGid})`, e);
            }
          }

          if (trashStock > 0 && this.trashThrowDoneDate !== today && !this.isBusyPaused()) {
            const hasUid = Boolean(trashUid && trashUid !== '0');
            const payloads = [
              hasUid ? { item: { id: RESTAURANT_TRASH_ID, uid: trashUid, count: 1 }, target: { host_gid: hostGid, use_config_id: RESTAURANT_TRASH_USE_CONFIG_ID } } : null,
              hasUid ? { item: { id: RESTAURANT_TRASH_ID, uid: trashUid, count: 1 }, target: { host_gid: hostGid, use_config_id: 0 } } : null,
              hasUid ? { item: { id: RESTAURANT_TRASH_ID, uid: trashUid, count: 1 }, target: { host_gid: hostGid } } : null,
              { item: { id: RESTAURANT_TRASH_ID, count: 1 }, target: { host_gid: hostGid, use_config_id: RESTAURANT_TRASH_USE_CONFIG_ID } },
              { item: { id: RESTAURANT_TRASH_ID, count: 1 }, target: { host_gid: hostGid, use_config_id: 0 } },
              { item: { id: RESTAURANT_TRASH_ID, count: 1 }, target: { host_gid: hostGid } },
            ].filter(Boolean);

            let reply = null;
            let lastErr = null;
            for (const payload of payloads) {
              if (this.isBusyPaused()) break;
              await this.guard.waitAction();
              try {
                reply = await this.client.call(ITEM_SVC, 'Use', payload, 15000, { tolerantDecode: true });
                break;
              } catch (e) {
                lastErr = e;
                const msg = String(e?.message || e || '');
                if (!msg.includes('1000020') && !msg.includes('1000019')) break;
              }
            }
            if (reply) {
              trashed += 1;
              trashStock = Math.max(0, trashStock - 1);
              const hasRem = reply?.restaurant && reply.restaurant.remaining_throw_times !== undefined;
              const remTimes = hasRem ? num(reply.restaurant.remaining_throw_times) : -1;
              if (remTimes >= 0) lastRemTimes = remTimes;
              if (remTimes === 0) {
                this.trashThrowDoneDate = today;
              }
            } else if (lastErr) {
              const msg = String(lastErr?.message || lastErr || '');
              if (/今日丢垃圾次数已达上限|次数已达上限|已达上限/.test(msg)) {
                this.trashThrowDoneDate = today;
              } else if (!/垃圾已满|位置|上限|1000020|1000019/.test(msg)) {
                this.noteError(`丢垃圾(${friend.name || hostGid})`, lastErr);
              }
            }
          }
        });
      } catch (e) {
        if (isFriendRestaurantRefusedError(e)) {
          this.friendVisitBlocked.set(hostGid, Date.now() + STUDY_BLOCK_MS);
          continue;
        }
        this.noteError(`进入好友餐厅(${friend.name || hostGid})`, e);
      }
    }
    if (trashed > 0) {
      this.log(`[好友餐厅] 丢垃圾 ${trashed} 次${lastRemTimes >= 0 ? `（今日剩余 ${lastRemTimes} 次）` : ''}`);
    }
    return { visited, mooched, helped, trashed };
  }

  // 6. 智能排班 + 自动雇佣员工（按灶台数配比人数、对口特长自动 ChangeStaffJob 换岗，择优雇佣，绝不花钻石 1004）
  async autoHire(restaurant = null) {
    const fetchOverview = () => this.rpc(
      'RestaurantStaffService',
      'GetEmployOverview',
      {},
      'GetEmployOverviewRequest',
      'GetEmployOverviewResponse'
    );
    let overview = await fetchOverview();
    let worker = overview?.employer_state || {};
    let staffs = Array.isArray(worker.staffs) ? worker.staffs : [];
    const stoveCount = countRestaurantStoves(restaurant);
    const roleNames = { 1: '厨师', 2: '服务员', 3: '安保' };

    // 6a. 在岗员工智能排班：按灶台配比消除超编岗位，并将特长更对口的员工换到对应岗位
    let moved = 0;
    const rebalancePlans = planStaffRoleRebalance(worker, stoveCount);
    for (const move of rebalancePlans) {
      if (this.isBusyPaused()) break;
      await this.guard.waitAction();
      try {
        await this.rpc(
          'RestaurantStaffService',
          'ChangeStaffJob',
          { employment_id: move.employmentId, job: move.to },
          'ChangeStaffJobRequest',
          'ChangeStaffJobResponse'
        );
        moved += 1;
        this.log(`[餐厅] 智能排班：${move.name} ${roleNames[move.from] || move.from} → ${roleNames[move.to] || move.to}`);
      } catch (e) {
        this.noteError(`智能排班(${move.name})`, e);
        break;
      }
    }
    if (moved > 0 && !this.isBusyPaused()) {
      try {
        overview = await fetchOverview();
        worker = overview?.employer_state || {};
        staffs = Array.isArray(worker.staffs) ? worker.staffs : [];
      } catch {
        return moved;
      }
    }

    const capacity = num(worker.max_staffs);
    if (capacity > 0 && staffs.length >= capacity) return moved;

    const targets = computeStaffRoleTargets(worker, stoveCount);
    const openJobs = [];
    for (const job of [1, 2, 3]) {
      const quota = (worker.quotas || []).find((q) => num(q.job) === job);
      const qMax = num(quota?.max);
      const current = staffs.filter((s) => num(s.job) === job).length;
      // StaffQuota.max === 0 表示该岗位无单岗硬上限，仅受总容量与灶台配比约束
      if (qMax > 0 && current >= qMax) continue;
      if (targets && current >= targets[job]) continue;
      openJobs.push({ job, current });
    }
    if (!openJobs.length) return moved;

    const candReply = await this.rpc(
      'RestaurantStaffService',
      'GetStaffCandidates',
      {},
      'GetStaffCandidatesRequest',
      'GetStaffCandidatesResponse'
    );
    const candidates = Array.isArray(candReply?.candidates) ? candReply.candidates : [];
    const voucherSpendable = await this.getVoucherSpendable();
    const safeCandidates = candidates.filter((r) => {
      if (num(r.state) !== 1 || num(r.target?.gid) <= 0) return false;
      const firstTier = (r.hire_costs || [])[0];
      if (!firstTier) return false;
      const tierCosts = firstTier.costs || (firstTier.cost ? [firstTier.cost] : []);
      if (hasForbiddenDecorCost(tierCosts)) return false;
      const voucherCost = tierCosts
        .filter((c) => num(c?.id ?? c?.item_id) === VOUCHER_ID)
        .reduce((sum, c) => sum + num(c?.count), 0);
      return voucherCost <= voucherSpendable;
    });
    if (!safeCandidates.length) return moved;

    const activeByType = collectActiveStaffBuffs(overview);
    const plans = [];
    for (const cand of safeCandidates) {
      const workingJob = num(cand.working_job);
      const firstTier = cand.hire_costs[0];
      const wage = num(firstTier?.wage);
      const isFriend = num(cand.target?.source) === 2 ? 1 : 0;
      for (const { job, current } of openJobs) {
        if (workingJob > 0 && workingJob !== job) continue;
        const score = evaluateStaffBuffsForRole(cand.buffs, job, activeByType);
        plans.push({ cand, job, current, wage, isFriend, ...score });
      }
    }
    if (!plans.length) return moved;

    plans.sort((a, b) =>
      (b.gradeGain > 0 ? 1 : 0) - (a.gradeGain > 0 ? 1 : 0)
      || b.gradeGain - a.gradeGain
      || b.newTypeCount - a.newTypeCount
      || b.peakGrade - a.peakGrade
      || b.exactRoleMatch - a.exactRoleMatch
      || b.hasMatchingBuff - a.hasMatchingBuff
      || b.backupGrade - a.backupGrade
      || b.isFriend - a.isFriend
      || a.current - b.current
      || a.wage - b.wage
    );
    const best = plans[0];
    const candidate = best.cand;
    const chosenJob = best.job;

    await this.guard.waitAction();
    const reply = await this.rpc(
      'RestaurantStaffService',
      'HireStaff',
      {
        targets: [
          {
            source: num(candidate.target?.source) || 1,
            target_id: num(candidate.target.gid),
            tier_id: num(candidate.hire_costs[0].tier_id),
            job: chosenJob,
            ark_token: '',
            cfg_id: num(candidate.cfg_id),
          },
        ],
      },
      'HireStaffRequest',
      'HireStaffResponse'
    );
    const firstResult = Array.isArray(reply?.results) ? reply.results[0] : null;
    if (firstResult && num(firstResult.code) > 0) {
      this.noteError('雇佣员工', new Error(`雇佣失败(code=${num(firstResult.code)})`));
      return moved;
    }
    return moved + 1;
  }

  // 6.5 自动用厨神券(1036)购买礼包商店小份外卖(80041)与限时商店大麦(6021)（对齐 qq-farm-bot-li PR#69：外卖按每日配额控量、大麦按限购买满，绝不花钻石 1004）
  async autoBuyChefVoucherGoods() {
    if (this.isBusyPaused()) return 0;
    let chefVoucherBalance = await this.getItemBalance(CHEF_VOUCHER_ID);
    if (chefVoucherBalance <= 0) return 0;

    const rawDailyLimit = CONFIG.farm.restaurantChefVoucherTakeoutDailyLimit;
    const takeoutDailyLimit = Number.isFinite(Number(rawDailyLimit))
      ? Math.max(0, Math.min(20, Math.floor(Number(rawDailyLimit))))
      : 1;

    const now = Date.now();
    const nowSec = Math.floor(now / 1000);
    const targets = [
      { quota: 'voucher', slotType: 8, itemId: SMALL_TAKEOUT_ITEM_ID, buyToLimit: false, dailyCap: takeoutDailyLimit },
      { quota: 'limited_voucher', slotType: 9, itemId: BARLEY_ITEM_ID, buyToLimit: true, dailyCap: 2 },
    ];
    let bought = 0;

    for (const target of targets) {
      if (this.isBusyPaused() || chefVoucherBalance <= 0) break;
      if (!target.buyToLimit && this.getDailyQuotaCount(target.quota) >= target.dailyCap) continue;

      let reply;
      try {
        reply = await this.client.call(MALL_SVC, 'GetMallListBySlotType', {
          slot_type: target.slotType,
          is_manual_open: false,
          global_scene_id: 3,
        });
      } catch {
        continue;
      }
      const goodsList = Array.isArray(reply?.goods_list) ? reply.goods_list : [];
      for (const g of goodsList) {
        if (this.isBusyPaused() || chefVoucherBalance <= 0) break;
        const gid = num(g?.goods_id);
        if (!g || !gid || (this.blockedMallGoods.get(gid) || 0) > now) continue;
        if (g.is_free === true || g.is_owned === true) continue;
        if (g.ad_only || g.share?.share_only || /分享/.test(String(g.name || ''))) continue;
        if (!isMallGoodsAvailable(g)) continue;
        // 严格仅允许厨神券(1036)，绝不花钻石(1004)或其他货币
        if (num(g.price?.id) !== CHEF_VOUCHER_ID) continue;
        const rewards = Array.isArray(g.reward_items) ? g.reward_items : [];
        if (!rewards.some((r) => num(r?.id) === target.itemId)) continue;

        const basePrice = num(g.price?.count);
        const discPrice = num(g.discount_price);
        const promoStart = num(g.promotion_start_time);
        const promoEnd = num(g.promotion_end_time) || num(g.discount_end_time);
        const inPromo = discPrice > 0 && (g.is_discounted || promoEnd > 0) && (!promoStart || promoStart <= nowSec) && (!promoEnd || promoEnd > nowSec);
        const unitPrice = inPromo ? discPrice : basePrice;
        if (unitPrice <= 0 || unitPrice > chefVoucherBalance) continue;

        const limitCount = num(g.purchase_limit?.limit_count);
        const boughtCount = num(g.purchase_limit?.bought_count);
        const serverRemaining = limitCount > 0 ? Math.max(0, limitCount - boughtCount) : null;
        const cap = target.buyToLimit
          ? (limitCount > 0 ? Math.min(limitCount, 99) : target.dailyCap)
          : target.dailyCap;
        const quotaLeft = Math.max(0, cap - this.getDailyQuotaCount(target.quota));
        if (quotaLeft <= 0) break;

        const times = Math.min(
          quotaLeft,
          serverRemaining !== null ? serverRemaining : quotaLeft,
          Math.floor(chefVoucherBalance / unitPrice)
        );
        for (let i = 0; i < times; i++) {
          if (this.isBusyPaused() || chefVoucherBalance < unitPrice) break;
          await this.guard.waitAction();
          try {
            const res = await this.client.call(MALL_SVC, 'Purchase', { goods_id: gid, count: 1 });
            if (res?.success === true) {
              chefVoucherBalance -= unitPrice;
              this.incDailyQuotaCount(target.quota, 1);
              bought += 1;
              this.log(`[餐厅] 厨神券购买：${g.name || `商品#${gid}`}`);
            } else {
              this.blockedMallGoods.set(gid, now + 30 * 60_000);
              break;
            }
          } catch (e) {
            if (!isBusyError(e)) this.blockedMallGoods.set(gid, now + 30 * 60_000);
            this.noteError(`厨神券购买(${g.name || gid})`, e);
            break;
          }
        }
      }
    }
    return bought;
  }

  // 7. 自动使用餐厅背包中的外卖道具（读场景 3 背包 + 传 use_config_id 与 uid 候选用例）
  async autoUseTakeout() {
    if (TABLES.takeoutItemIds.size === 0 && Object.keys(RESTAURANT_TAKEOUT_USE_CONFIG).length === 0) return 0;
    const bagItems = await this.getRestaurantBag();
    const items = bagItems.filter(
      (it) =>
        (TABLES.takeoutItemIds.has(num(it?.id)) || Boolean(RESTAURANT_TAKEOUT_USE_CONFIG[num(it?.id)])) &&
        num(it?.count) > 0 &&
        !it?.locked &&
        !it?.is_locked
    );
    if (!items.length) return 0;

    const selfGid = num(this.client.gid);
    let used = 0;
    for (const it of items) {
      if (this.isBusyPaused()) break;
      const id = num(it.id);
      const count = Math.max(1, num(it.count));
      const useConfigId = RESTAURANT_TAKEOUT_USE_CONFIG[id] || 0;
      const uidStr = it.uid != null ? String(it.uid).trim() : '';
      const hasUid = Boolean(uidStr && uidStr !== '0');
      const candidates = useConfigId > 0
        ? [
          hasUid && selfGid > 0 ? { item: { id, uid: uidStr, count }, target: { host_gid: selfGid, use_config_id: useConfigId } } : null,
          hasUid ? { item: { id, uid: uidStr, count }, target: { use_config_id: useConfigId } } : null,
          selfGid > 0 ? { item: { id, uid: String(id), count }, target: { host_gid: selfGid, use_config_id: useConfigId } } : null,
          selfGid > 0 ? { item: { id, count }, target: { host_gid: selfGid, use_config_id: useConfigId } } : null,
          { item: { id, count }, target: { use_config_id: useConfigId } },
        ].filter(Boolean)
        : [
          hasUid ? { item: { id, uid: uidStr, count } } : { item: { id, count } },
        ];

      let ok = false;
      let lastErr = null;
      for (const payload of candidates) {
        if (this.isBusyPaused()) break;
        await this.guard.waitAction();
        try {
          const rep = await this.client.call(ITEM_SVC, 'Use', payload, 15000, { tolerantDecode: true });
          if (rep?.__decodeFailed) {
            this.log(
              `[餐厅] 外卖 #${id} 服务端已执行成功，回包解码跳过(${rep.__decodeError}${rep.__rawHex ? `, hex=${rep.__rawHex}` : ''})`,
              'WARN'
            );
          }
          ok = true;
          break;
        } catch (e) {
          lastErr = e;
          const msg = String(e?.message || e || '');
          if (!msg.includes('1000020') && !msg.includes('1000019')) break;
        }
      }
      if (ok) {
        used += count;
      } else if (lastErr) {
        this.noteError(`使用外卖道具 #${id}`, lastErr);
      }
    }
    return used;
  }

  // 7.5 自动摆放餐厅背包中的装饰花朵道具（大麦 6021 / 满堂红 6022 / 彩蝶迎宾 6023，对齐 qq-farm-bot-li PR#69）
  async autoUseDecorItems() {
    if (this.isBusyPaused() || Date.now() < this.decorFullUntil) return 0;
    const bagItems = await this.getRestaurantBag();
    const items = bagItems.filter(
      (it) => RESTAURANT_DECOR_USE_CONFIG[num(it?.id)] && num(it?.count) > 0 && !it?.locked && !it?.is_locked
    );
    if (!items.length) return 0;

    const selfGid = num(this.client.gid);
    let placed = 0;
    for (const it of items.slice(0, 3)) {
      if (this.isBusyPaused()) break;
      const id = num(it.id);
      const useConfigId = RESTAURANT_DECOR_USE_CONFIG[id];
      const name = RESTAURANT_DECOR_NAMES[id] || `装饰#${id}`;
      const uidStr = it.uid != null ? String(it.uid).trim() : '';
      const hasUid = Boolean(uidStr && uidStr !== '0');
      const candidates = [
        hasUid && selfGid > 0 ? { item: { id, uid: uidStr, count: 1 }, target: { host_gid: selfGid, use_config_id: useConfigId } } : null,
        hasUid ? { item: { id, uid: uidStr, count: 1 }, target: { use_config_id: useConfigId } } : null,
        selfGid > 0 ? { item: { id, count: 1 }, target: { host_gid: selfGid, use_config_id: useConfigId } } : null,
        { item: { id, count: 1 }, target: { use_config_id: useConfigId } },
      ].filter(Boolean);

      let reply = null;
      let lastErr = null;
      for (const payload of candidates) {
        if (this.isBusyPaused()) break;
        await this.guard.waitAction();
        try {
          reply = await this.client.call(ITEM_SVC, 'Use', payload, 15000, { tolerantDecode: true });
          break;
        } catch (e) {
          lastErr = e;
          const msg = String(e?.message || e || '');
          if (!msg.includes('1000020') && !msg.includes('1020001')) break;
        }
      }
      if (reply) {
        if (reply.__decodeFailed) {
          placed += 1;
          this.log(
            `[餐厅] 自动摆放餐厅装饰：${name}（回包解码跳过: ${reply.__decodeError}${reply.__rawHex ? `, hex=${reply.__rawHex}` : ''}）`,
            'WARN'
          );
        } else {
          const usedCount = (reply?.used_items || []).reduce((sum, r) => sum + num(r?.count), 0);
          const placedSocial = Array.isArray(reply?.restaurant?.social_items) ? reply.restaurant.social_items.length : 0;
          const hasRemCap = reply?.restaurant && reply.restaurant.remaining_capacity !== undefined;
          const remCap = hasRemCap ? num(reply.restaurant.remaining_capacity) : -1;
          if (usedCount > 0 || placedSocial > 0 || (reply?.items || []).length > 0) {
            placed += 1;
            this.log(`[餐厅] 自动摆放餐厅装饰：${name}${remCap >= 0 ? `（剩余花篮位 ${remCap}）` : ''}`);
          }
          if (remCap === 0) {
            this.decorFullUntil = Date.now() + DECOR_FULL_BACKOFF_MS;
            break;
          }
        }
      } else if (lastErr) {
        const msg = String(lastErr?.message || lastErr || '');
        if (/没有更多位置|位置|已满/.test(msg)) {
          this.decorFullUntil = Date.now() + DECOR_FULL_BACKOFF_MS;
        } else if (!/1000020|1020001|摆放|次数/.test(msg)) {
          this.noteError(`摆放装饰(${name})`, lastErr);
        }
        break;
      }
    }
    return placed;
  }

  // 8. 自动领取餐厅三活动奖励（开业大吉 + 爆单计划免费档 + 餐厅相聚已达标档）
  async claimEvents() {
    let total = 0;
    const attempted = new Set();

    // 8a) 任务型活动（开业大吉：cmd 82 领任务 / cmd 83 领套装里程碑）
    for (let pass = 0; pass < 5 && !this.isBusyPaused(); pass++) {
      const listReply = await this.client.call(
        ACTIVITY_SVC,
        'List',
        { game_scene_id: 3 },
        15000,
        {
          reqType: 'gamepb.activitypb.ActivityListRequest',
          respType: 'gamepb.activitypb.ActivityListReply',
        }
      );
      const groups = flattenActivityGroups(listReply?.activities || []);
      let claimed = 0;

      for (const group of groups) {
        if (this.isBusyPaused()) break;
        const actId = num(group?.activity?.activity_id);
        const taskBody = group?.task;
        if (!actId || !taskBody) continue;

        for (const t of taskBody.tasks || []) {
          if (this.isBusyPaused()) break;
          if (num(t.status) !== 2) continue;
          const taskId = num(t.task_id);
          const key = `${actId}:task:${taskId}`;
          if (attempted.has(key)) continue;
          attempted.add(key);
          await this.guard.waitAction();
          try {
            await this.client.call(
              ACTIVITY_SVC,
              'Operate',
              { id: actId, cmd: 82, task_claim: { task_id: taskId } },
              15000,
              {
                reqType: 'gamepb.activitypb.RestaurantOperateRequest',
                respType: 'gamepb.activitypb.ActivityOperateReply',
              }
            );
            total += 1;
            claimed += 1;
          } catch (e) {
            this.noteError('活动任务领奖', e);
          }
        }

        for (const tier of taskBody.tiers || []) {
          if (this.isBusyPaused()) break;
          if (num(tier.status) !== 2) continue;
          const tierId = num(tier.tier_id);
          const key = `${actId}:tier:${tierId}`;
          if (attempted.has(key)) continue;
          attempted.add(key);
          await this.guard.waitAction();
          try {
            await this.client.call(
              ACTIVITY_SVC,
              'Operate',
              { id: actId, cmd: 83, task_tier_claim: { tier_id: tierId } },
              15000,
              {
                reqType: 'gamepb.activitypb.RestaurantOperateRequest',
                respType: 'gamepb.activitypb.ActivityOperateReply',
              }
            );
            total += 1;
            claimed += 1;
          } catch (e) {
            this.noteError('活动里程碑领奖', e);
          }
        }
      }
      if (!claimed) break;
    }

    if (this.isBusyPaused()) return total;

    // 8b) 成长基金/爆单计划（仅领可领免费档 cmd 76，绝不解锁付费轨）+ 餐厅相聚（cmd 110）
    const listReply = await this.client.call(
      ACTIVITY_SVC,
      'List',
      { game_scene_id: 3 },
      15000,
      {
        reqType: 'gamepb.activitypb.ActivityListRequest',
        respType: 'gamepb.activitypb.ActivityListReply',
      }
    );
    const groups = flattenActivityGroups(listReply?.activities || []);

    for (const group of groups) {
      if (this.isBusyPaused()) break;
      const actId = num(group?.activity?.activity_id);
      if (!actId) continue;

      const now = Date.now();
      if (group?.growth_fund) {
        const fund = group.growth_fund;
        const rawEntries = [
          ...(Array.isArray(fund.tiers) ? fund.tiers.map((tier) => ({ tier, groupUnlocked: Boolean(fund.unlocked) })) : []),
          ...(Array.isArray(fund.groups)
            ? fund.groups.flatMap((g) =>
              Array.isArray(g?.tiers)
                ? g.tiers.map((tier) => ({ tier, groupUnlocked: Boolean(fund.unlocked || g?.unlocked) }))
                : []
            )
            : []),
        ];
        const claimableTierIds = [];
        const seenTierIds = new Set();
        for (const { tier, groupUnlocked } of rawEntries) {
          const tierId = num(tier?.tier_id);
          if (tierId <= 0 || seenTierIds.has(tierId)) continue;
          const blockKey = `${actId}:gf:${tierId}`;
          if ((this.blockedEventClaims.get(blockKey) || 0) > now) continue;
          if (!groupUnlocked && tier?.free_claimed === true) continue;
          const reached = tier?.reached === true || (num(tier?.state) === 2 && !tier?.free_claimed && !tier?.paid_claimed);
          const canClaim = tier?.claimable === true || (num(tier?.state) === 2 && reached);
          if (!canClaim) continue;
          seenTierIds.add(tierId);
          claimableTierIds.push(tierId);
        }

        if (claimableTierIds.length > 0 && !this.isBusyPaused()) {
          const countClaimed = (reply, fallbackCount) => {
            const rsp = reply?.growth_fund_claim || reply || {};
            const claimedList = rsp.claimed_tier_ids || rsp.claimed_tiers || reply?.claimed_tier_ids || reply?.claimed_tiers || [];
            const awardList = rsp.awards || rsp.rewards || reply?.awards || reply?.rewards || [];
            if (Array.isArray(claimedList) && claimedList.length > 0) return claimedList.length;
            if (Array.isArray(awardList) && awardList.length > 0) return fallbackCount;
            return 0;
          };

          // 优先一键领取全部已达标免费档（不传 growth_fund_claim），未确认时回退逐档领取
          let batchClaimed = 0;
          await this.guard.waitAction();
          try {
            const batchReply = await this.client.call(
              ACTIVITY_SVC,
              'Operate',
              { id: actId, cmd: 76 },
              15000,
              {
                reqType: 'gamepb.activitypb.RestaurantOperateRequest',
                respType: 'gamepb.activitypb.ActivityOperateReply',
              }
            );
            batchClaimed = countClaimed(batchReply, claimableTierIds.length);
            if (batchClaimed > 0) total += batchClaimed;
          } catch (e) {
            if (isBusyError(e)) this.noteError('爆单计划领奖', e);
          }

          if (batchClaimed === 0 && !this.isBusyPaused()) {
            for (const tierId of claimableTierIds) {
              if (this.isBusyPaused()) break;
              const blockKey = `${actId}:gf:${tierId}`;
              await this.guard.waitAction();
              try {
                const reply = await this.client.call(
                  ACTIVITY_SVC,
                  'Operate',
                  { id: actId, cmd: 76, growth_fund_claim: { tier_id: tierId } },
                  15000,
                  {
                    reqType: 'gamepb.activitypb.RestaurantOperateRequest',
                    respType: 'gamepb.activitypb.ActivityOperateReply',
                  }
                );
                const claimedCount = countClaimed(reply, 1);
                if (claimedCount > 0) {
                  total += claimedCount;
                } else {
                  this.blockedEventClaims.set(blockKey, now + 30 * 60_000);
                }
              } catch (e) {
                if (!isBusyError(e)) this.blockedEventClaims.set(blockKey, now + 30 * 60_000);
                this.noteError('爆单计划领奖', e);
              }
            }
          }
        }
      }

      if (group?.invite_gift && !this.isBusyPaused()) {
        const tierIds = (group.invite_gift.tiers || [])
          .filter((t) => num(t?.status) === 1)
          .map((t) => num(t.tier_id))
          .filter((id) => id > 0 && (this.blockedEventClaims.get(`${actId}:ig:${id}`) || 0) <= now);
        if (tierIds.length > 0) {
          await this.guard.waitAction();
          try {
            const reply = await this.client.call(
              ACTIVITY_SVC,
              'Operate',
              { id: actId, cmd: 110, invite_gift_claim_all: { tier_ids: tierIds } },
              15000,
              {
                reqType: 'gamepb.activitypb.RestaurantOperateRequest',
                respType: 'gamepb.activitypb.ActivityOperateReply',
              }
            );
            const rsp = reply?.invite_gift_claim_all || reply || {};
            const claimedList = rsp.claimed_tier_ids || rsp.claimed_tiers || reply?.claimed_tier_ids || reply?.claimed_tiers || [];
            const awardList = rsp.awards || rsp.rewards || reply?.awards || reply?.rewards || [];
            const claimedCount = Array.isArray(claimedList) && claimedList.length > 0
              ? claimedList.length
              : (Array.isArray(awardList) && awardList.length > 0 ? tierIds.length : 0);
            if (claimedCount > 0) {
              total += claimedCount;
            } else {
              for (const id of tierIds) this.blockedEventClaims.set(`${actId}:ig:${id}`, now + 30 * 60_000);
            }
          } catch (e) {
            if (!isBusyError(e)) {
              for (const id of tierIds) this.blockedEventClaims.set(`${actId}:ig:${id}`, now + 30 * 60_000);
            }
            this.noteError('餐厅相聚领奖', e);
          }
        }
      }
    }

    return total;
  }

  // 9. 自动领取餐厅任务（含 1.5/2 倍分享奖励）与活跃度宝箱
  async claimTasks() {
    let total = 0;
    const attempted = new Set();
    let lastInfo = null;
    let needRefresh = false;
    for (let pass = 0; pass < 5 && !this.isBusyPaused(); pass++) {
      const reply = await this.client.call(TASK_SVC, 'TaskInfo', { global_scene_id: 3 });
      const info = reply?.task_info;
      if (!info) break;
      lastInfo = info;
      needRefresh = false;
      const all = [
        ...(info.growth_tasks || []),
        ...(info.daily_tasks || []),
        ...(info.tasks || []),
      ];
      const claimable = all.filter((t) => {
        const id = num(t?.id);
        if (id <= 0 || attempted.has(id)) return false;
        if ([4, 5].includes(num(t?.task_type))) return false;
        if (!t?.is_unlocked || t?.is_claimed) return false;
        const target = num(t?.total_progress);
        return target > 0 && num(t?.progress) >= target;
      });
      if (!claimable.length) break;

      let claimedThisPass = 0;
      for (const t of claimable) {
        if (this.isBusyPaused()) break;
        const id = num(t.id);
        attempted.add(id);
        const useShare = num(t.share_multiple) > 1;
        await this.guard.waitAction();
        try {
          await this.client.call(TASK_SVC, 'ClaimTaskReward', { id, do_shared: useShare });
          total += 1;
          claimedThisPass += 1;
          needRefresh = true;
        } catch (e) {
          this.noteError(`领取任务 ${t.desc || id}`, e);
        }
      }
      if (!claimedThisPass) break;
    }

    if (needRefresh && !this.isBusyPaused()) {
      try {
        const reply = await this.client.call(TASK_SVC, 'TaskInfo', { global_scene_id: 3 });
        if (reply?.task_info) lastInfo = reply.task_info;
      } catch (e) {
        this.noteError('刷新活跃度信息', e);
      }
    }

    for (const active of lastInfo?.actives || []) {
      if (this.isBusyPaused()) break;
      const pointIds = (active.rewards || [])
        .filter((r) => num(r.status) === 2)
        .map((r) => num(r.point_id))
        .filter((n) => n > 0);
      if (!pointIds.length) continue;
      await this.guard.waitAction();
      try {
        await this.client.call(TASK_SVC, 'ClaimDailyReward', {
          type: num(active.type),
          point_ids: pointIds,
        });
        total += pointIds.length;
      } catch (e) {
        this.noteError('领取活跃度宝箱', e);
      }
    }
    return total;
  }

  // 10. 自动领取餐厅商城每日免费礼包（覆盖 8=礼包商店、9=限时商店，跳过分享/广告商品）
  async claimDailyGift() {
    let bought = 0;
    const seenGoods = new Set();
    for (const slotType of [8, 9]) {
      if (this.isBusyPaused()) break;
      let reply;
      try {
        reply = await this.client.call(MALL_SVC, 'GetMallListBySlotType', {
          slot_type: slotType,
          is_manual_open: false,
          global_scene_id: 3,
        });
      } catch (e) {
        if (slotType === 8) this.noteError('读取餐厅商城', e);
        continue;
      }
      const goods = Array.isArray(reply?.goods_list) ? reply.goods_list : [];
      const free = goods.filter((g) => {
        const gid = num(g?.goods_id);
        if (!g || !gid || seenGoods.has(gid)) return false;
        if (g.is_free !== true && num(g.price?.count) !== 0) return false;
        if (g.ad_only || g.share?.share_only || /分享/.test(String(g.name || ''))) return false;
        return isMallGoodsAvailable(g);
      });

      for (const g of free) {
        if (this.isBusyPaused()) break;
        const gid = num(g.goods_id);
        seenGoods.add(gid);
        await this.guard.waitAction();
        try {
          const res = await this.client.call(MALL_SVC, 'Purchase', {
            goods_id: gid,
            count: 1,
          });
          if (res?.success === true) bought += 1;
        } catch (e) {
          this.noteError('每日礼包领取', e);
        }
      }
    }
    return bought;
  }

  // 10.2 自动上报餐厅每日分享（share_id=204, doc_id=3001）并领取每日分享奖励及商城分享专属礼包
  async claimShareGift(force = false) {
    if (this.isBusyPaused()) return 0;
    const today = todayKey();
    if (!force && this.shareGiftDoneDate === today) return 0;
    if (!force && Date.now() - this.shareGiftLastTryAt < 60_000) return 0;
    this.shareGiftLastTryAt = Date.now();

    let claimed = 0;
    let handled = false;
    try {
      await this.client.call(SHARE_SVC, 'CheckCanShare', {}).catch(() => null);

      await this.guard.waitAction();
      try {
        await this.client.call(SHARE_SVC, 'ReportShare', {
          share_id: RESTAURANT_SHARE_ID,
          doc_id: RESTAURANT_SHARE_DOC_ID,
        });
      } catch (e) {
        const msg = String(e?.message || e || '');
        if (!msg.includes('1009001')) {
          this.noteError('餐厅每日分享上报', e);
        }
      }

      if (!this.isBusyPaused()) {
        await this.guard.waitAction();
        try {
          const reward = await this.client.call(SHARE_SVC, 'ClaimShareReward', {
            share_id: RESTAURANT_SHARE_ID,
          });
          const rewards = Array.isArray(reward?.rewards) ? reward.rewards : [];
          if (rewards.length > 0) {
            claimed += rewards.length;
            handled = true;
          }
        } catch (e) {
          const msg = String(e?.message || e || '');
          if (msg.includes('1009001')) {
            handled = true;
          } else {
            this.noteError('餐厅每日分享奖励领取', e);
          }
        }
      }

      if (!this.isBusyPaused()) {
        const reply = await this.client.call(MALL_SVC, 'GetMallListBySlotType', {
          slot_type: 8,
          is_manual_open: false,
          global_scene_id: 3,
        });
        const goods = Array.isArray(reply?.goods_list) ? reply.goods_list : [];
        const shareGoods = goods.filter((g) => {
          if (!g || !num(g.goods_id) || g.is_owned) return false;
          if (!g.share?.share_only || num(g.share?.share_status) !== 2) return false;
          return isMallGoodsAvailable(g);
        });
        for (const g of shareGoods) {
          if (this.isBusyPaused()) break;
          const gid = num(g.goods_id);
          await this.guard.waitAction();
          try {
            await this.client.call(MALL_SVC, 'Purchase', { goods_id: gid, count: 1 });
            claimed += 1;
          } catch (e) {
            this.noteError(`分享礼包(${g.name || gid})`, e);
          }
        }
      }

      if (claimed > 0 || handled) this.shareGiftDoneDate = today;
      return claimed;
    } catch (e) {
      this.noteError('餐厅每日分享礼包', e);
      return 0;
    }
  }

  // 10.5 允许用点券(1002)优先购买餐厅商城中的装扮/皮肤（绝不花钻石 1004，用完即停）
  async autoBuyVoucherDecor() {
    if (this.isBusyPaused()) return 0;
    const reserve = Math.max(0, Number(CONFIG.farm.restaurantVoucherMinReserve || 0));
    const voucherBalance = await this.getItemBalance(VOUCHER_ID);
    let spendable = voucherBalance - reserve;
    if (spendable <= 0) return 0;

    const now = Date.now();
    const nowSec = Math.floor(now / 1000);
    const seenGoods = new Set();
    const candidates = [];
    const decorNameRe = /皮肤|装扮|外观|主题|套装|地板|墙纸|地毯|桌椅|灶台|出餐台|学艺台|摆件|墙饰|招牌/;

    for (const slotType of [8, 9]) {
      if (this.isBusyPaused()) break;
      let reply;
      try {
        reply = await this.client.call(MALL_SVC, 'GetMallListBySlotType', {
          slot_type: slotType,
          is_manual_open: false,
          global_scene_id: 3,
        });
      } catch {
        continue;
      }
      for (const g of Array.isArray(reply?.goods_list) ? reply.goods_list : []) {
        const gid = num(g?.goods_id);
        if (!g || !gid || seenGoods.has(gid)) continue;
        seenGoods.add(gid);
        if ((this.blockedMallGoods.get(gid) || 0) > now) continue;
        if (g.is_free === true || g.is_owned === true) continue;
        if (g.ad_only || g.share?.share_only || /分享/.test(String(g.name || ''))) continue;
        if (!isMallGoodsAvailable(g)) continue;

        // 严格只允许点券(1002)，绝不花钻石(1004)或其他货币
        if (num(g.price?.id) !== VOUCHER_ID) continue;
        const basePrice = num(g.price?.count);
        const discPrice = num(g.discount_price);
        const promoStart = num(g.promotion_start_time);
        const promoEnd = num(g.promotion_end_time) || num(g.discount_end_time);
        const inPromo = discPrice > 0 && (g.is_discounted || promoEnd > 0) && (!promoStart || promoStart <= nowSec) && (!promoEnd || promoEnd > nowSec);
        const unitPrice = inPromo ? discPrice : basePrice;
        if (unitPrice <= 0 || unitPrice > spendable) continue;

        const rewardItems = Array.isArray(g.reward_items) ? g.reward_items : [];
        let maxScore = 0;
        let exactDecorMatch = num(g.product_type) === 3;
        for (const item of rewardItems) {
          const iid = num(item?.id);
          if (iid <= 0) continue;
          const skin = TABLES.skinMap.get(iid);
          if (skin) {
            exactDecorMatch = true;
            if (num(skin.score) > maxScore) maxScore = num(skin.score);
          } else if (TABLES.furnitureMap.has(iid) || TABLES.furnitureBySkin.has(iid)) {
            exactDecorMatch = true;
          }
        }
        const nameMatch = decorNameRe.test(String(g.name || ''));
        if (!exactDecorMatch && !nameMatch) continue;

        candidates.push({
          gid,
          name: String(g.name || `装扮#${gid}`),
          unitPrice,
          maxScore,
          exactDecorMatch: exactDecorMatch ? 1 : 0,
        });
      }
    }

    candidates.sort((a, b) =>
      b.maxScore - a.maxScore
      || b.exactDecorMatch - a.exactDecorMatch
      || a.unitPrice - b.unitPrice
      || a.gid - b.gid
    );

    let bought = 0;
    for (const c of candidates) {
      if (this.isBusyPaused() || spendable < c.unitPrice) break;
      await this.guard.waitAction();
      try {
        const res = await this.client.call(MALL_SVC, 'Purchase', {
          goods_id: c.gid,
          count: 1,
        });
        if (res?.success === true) {
          spendable -= c.unitPrice;
          bought += 1;
          this.log(`[餐厅] 点券购买装扮：${c.name}`);
        } else {
          this.blockedMallGoods.set(c.gid, now + 30 * 60_000);
        }
      } catch (e) {
        if (!isBusyError(e)) this.blockedMallGoods.set(c.gid, now + 30 * 60_000);
        this.noteError(`点券购买装扮(${c.name})`, e);
      }
    }
    return bought;
  }

  async getVoucherSpendable() {
    const reserve = Math.max(0, Number(CONFIG.farm.restaurantVoucherMinReserve || 0));
    const voucherBalance = await this.getItemBalance(VOUCHER_ID);
    return Math.max(0, voucherBalance - reserve);
  }

  // 校验 PreviewSaveLayout 返回的费用：装修/换肤允许美食金币(1034)与点券(1002，遵守保底)，严禁钻石(1004)
  async validateLayoutCosts(costs, wallet = null) {
    if (hasForbiddenDecorCost(costs)) {
      return { ok: false, coinCost: 0, voucherCost: 0, reason: '保存布局包含禁用货币(钻石)' };
    }
    const needed = new Map();
    for (const row of costs || []) {
      const id = num(row?.id ?? row?.item_id);
      const count = num(row?.count);
      if (id > 0 && count > 0) needed.set(id, (needed.get(id) || 0) + count);
    }
    let coinCost = 0;
    let voucherCost = 0;
    for (const [id, count] of needed) {
      if (id === FOOD_COIN_ID) {
        coinCost = count;
        const bal = wallet ? wallet.balance : await this.getItemBalance(FOOD_COIN_ID);
        if (bal < count) return { ok: false, coinCost, voucherCost, reason: '保存布局所需美食金币不足' };
      } else if (id === VOUCHER_ID) {
        voucherCost = count;
        const spendable = await this.getVoucherSpendable();
        if (spendable < count) return { ok: false, coinCost, voucherCost, reason: '保存布局所需点券不足(含保底)' };
      } else {
        const bal = await this.getItemBalance(id);
        if (bal < count) return { ok: false, coinCost, voucherCost, reason: `保存布局所需道具 #${id} 不足` };
      }
    }
    return { ok: true, coinCost, voucherCost, reason: '' };
  }

  // 先调用 PreviewSaveLayout 获取服务端校验后的 change 与费用，再调用 SaveLayout 保存
  async saveLayoutWithPreview(layoutId, name, change, wallet = null) {
    await this.guard.waitAction();
    const preview = await this.rpc('RestaurantBuildService', 'PreviewSaveLayout', {
      layout_id: num(layoutId),
      change,
    });
    const check = await this.validateLayoutCosts(preview?.costs, wallet);
    if (!check.ok) throw new Error(check.reason || '保存布局所需货币不足');
    await this.guard.waitAction();
    const res = await this.rpc('RestaurantBuildService', 'SaveLayout', {
      layout_id: num(layoutId),
      change: preview?.change || change,
      name: String(name || ''),
    });
    if (wallet && check.coinCost > 0) {
      wallet.balance = Math.max(0, wallet.balance - check.coinCost);
    }
    return { reply: res, coinCost: check.coinCost, voucherCost: check.voucherCost };
  }

  // 11a. 单轮连续摆清仓库中所有未摆放的桌椅（先过滤已占用坐标再从内向外探测）
  async autoPlaceFurniture(restaurant, inventoryReply, wallet = null) {
    if (Date.now() < this.placementBlockedUntil || this.isBusyPaused()) return 0;
    const layout = restaurant?.layout;
    if (!layout?.layout_id) return 0;

    if (!Array.isArray(layout.furnitures)) layout.furnitures = [];
    const placed = layout.furnitures;
    const placedIds = new Set(placed.map((row) => num(row?.instance_id)));
    const inventory = Array.isArray(inventoryReply?.furnitures) ? inventoryReply.furnitures : [];
    const candidates = inventory.filter((row) => {
      if (!row || placedIds.has(num(row.instance_id))) return false;
      const cfg = furnitureOf(row.item_id);
      return cfg?.furniture_type === '桌椅' && num(row.instance_id) > 0;
    });
    if (!candidates.length) return 0;

    const occupied = new Set(
      placed.map((row) => `${num(row?.placement?.position_x)}:${num(row?.placement?.position_y)}`)
    );
    const existing = placed.find((row) => furnitureOf(row?.item_id)?.furniture_type === '桌椅')?.placement;
    const zoneId = num(existing?.zone_id) || 102;
    const defaultDir = num(existing?.direction) || 2;
    const layoutId = num(layout.layout_id);
    const allSchemePos = schemeTablePositions();
    const MAX_PLACE_PER_ROUND = 12;
    const MAX_PLACE_ATTEMPTS = 12;
    let placedCount = 0;

    for (const candidate of candidates) {
      if (this.isBusyPaused() || placedCount >= MAX_PLACE_PER_ROUND) break;
      const now = Date.now();
      const freePositions = allSchemePos.filter((pos) => !occupied.has(`${pos.x}:${pos.y}`));
      const probeQueue = [];
      const seenProbe = new Set();
      for (const pos of freePositions) {
        const dir = Number.isFinite(pos.direction) ? pos.direction : defaultDir;
        const k = `${pos.x}:${pos.y}:${dir}`;
        if (!seenProbe.has(k)) {
          seenProbe.add(k);
          probeQueue.push({ x: pos.x, y: pos.y, dir });
        }
      }
      for (const pos of freePositions) {
        if (!Number.isFinite(defaultDir) || defaultDir === pos.direction) continue;
        const k = `${pos.x}:${pos.y}:${defaultDir}`;
        if (!seenProbe.has(k)) {
          seenProbe.add(k);
          probeQueue.push({ x: pos.x, y: pos.y, dir: defaultDir });
        }
      }

      const unblockedProbes = probeQueue.filter(
        (p) => (this.failedPlacementSlots.get(`${layoutId}:${p.x}:${p.y}:${p.dir}`) || 0) <= now
      );
      let attempts = 0;
      let lastError = '';
      let placedThis = false;

      for (const p of unblockedProbes) {
        if (attempts >= MAX_PLACE_ATTEMPTS || this.isBusyPaused()) break;
        attempts += 1;
        const placedItem = {
          instance_id: num(candidate.instance_id),
          item_id: num(candidate.item_id),
          placement: { zone_id: zoneId, position_x: p.x, position_y: p.y, direction: p.dir },
        };
        try {
          await this.saveLayoutWithPreview(layoutId, String(layout.name || ''), {
            added: [placedItem],
          }, wallet);
          layout.furnitures.push({
            instance_id: placedItem.instance_id,
            item_id: placedItem.item_id,
            level: num(candidate.level) || 1,
            placement: placedItem.placement,
          });
          placedIds.add(placedItem.instance_id);
          occupied.add(`${p.x}:${p.y}`);
          placedCount += 1;
          placedThis = true;
          this.log('[餐厅] 自动摆放桌椅');
          break;
        } catch (error) {
          if (isBusyError(error)) {
            this.noteError('自动摆放', error);
            return placedCount;
          }
          lastError = String(error?.message || error || '');
          this.failedPlacementSlots.set(`${layoutId}:${p.x}:${p.y}:${p.dir}`, Date.now() + PLACEMENT_BACKOFF_MS);
        }
      }

      if (!placedThis) {
        if (attempts < MAX_PLACE_ATTEMPTS) {
          this.placementBlockedUntil = Date.now() + PLACEMENT_BACKOFF_MS;
          const reason = lastError ? `，原因: ${lastError}` : '';
        }
        break;
      }
    }
    return placedCount;
  }

  // 11a-skin. 自动应用及解锁最高装扮分皮肤 先批量应用已解锁，再通过 PreviewSaveLayout + SaveLayout 解锁高分皮肤，仅花美食金币 1034）
  async autoApplyBestSkins(restaurant, inventoryReply, wallet = null) {
    if (this.isBusyPaused()) return 0;
    const layout = restaurant?.layout;
    if (!layout?.layout_id) return 0;
    const level = num(restaurant?.profile?.level);
    const decorLevel = num(restaurant?.score?.decor_level);
    const unlocked = new Set((inventoryReply?.skin_ids || []).map((id) => num(id)).filter((id) => id > 0));
    const skinGoodsByItem = new Map(
      (Array.isArray(inventoryReply?.skin_goods) ? inventoryReply.skin_goods : [])
        .map((r) => [num(r?.item_id), r])
        .filter(([id]) => id > 0)
    );
    let totalApplied = 0;

    // 阶段 1：先把所有已解锁的最高装扮分皮肤一次性批量套用到全部已摆放家具（含本轮新摆桌椅）
    if (unlocked.size > 0) {
      const updated = [];
      const targetRefs = [];
      for (const item of layout.furnitures || []) {
        const cfg = furnitureOf(item.item_id);
        if (!cfg || !item.placement) continue;
        const candidates = furnitureSkinsOf(cfg.id).filter((row) => unlocked.has(num(row.id)));
        if (!candidates.length) continue;
        const currentId = num(item.skin?.skin_id);
        const currentSkin = candidates.find((row) => num(row.id) === currentId) || candidates[0];
        const best = candidates.reduce((a, b) => (num(b.score) > num(a.score) ? b : a), currentSkin);
        if (num(best.id) === currentId) continue;
        updated.push({
          instance_id: num(item.instance_id),
          item_id: num(item.item_id),
          placement: item.placement,
          skin: { skin_id: num(best.id) },
        });
        targetRefs.push({ item, skinId: num(best.id) });
      }
      if (updated.length > 0) {
        try {
          await this.saveLayoutWithPreview(num(layout.layout_id), String(layout.name || ''), { updated }, wallet);
          for (const ref of targetRefs) {
            ref.item.skin = { skin_id: ref.skinId };
          }
          totalApplied += updated.length;
          this.log('[餐厅] 自动应用最高装扮分皮肤');
        } catch (error) {
          this.noteError('自动换肤', error);
          if (this.isBusyPaused()) return totalApplied;
        }
      }
    }

    // 阶段 2：尝试通过 PreviewSaveLayout + SaveLayout 解锁并应用更高装扮分的未拥有皮肤（每轮最多解锁 1 款，严格仅花美食金币 1034）
    const now = Date.now();
    for (const item of layout.furnitures || []) {
      if (this.isBusyPaused()) break;
      const cfg = furnitureOf(item.item_id);
      if (!cfg || !item.placement) continue;
      const skins = furnitureSkinsOf(cfg.id)
        .filter((row) => !row.isDisabled && num(row.score) >= 0)
        .sort((a, b) => num(b.score) - num(a.score));
      const currentId = num(item.skin?.skin_id);
      const currentScore = num(skins.find((row) => num(row.id) === currentId)?.score);

      for (const skin of skins) {
        const skinId = num(skin.id);
        if (num(skin.score) <= currentScore) break;
        if (unlocked.has(skinId)) continue;
        if ((this.blockedSkins.get(skinId) || 0) > now) continue;

        const goods = shopGoodsByItemId(skinId, 10);
        if (!goods || !conditionMet(goods.conds, level, decorLevel)) continue;
        const invRow = skinGoodsByItem.get(skinId);
        if (invRow && num(invRow.limit_count) > 0 && num(invRow.bought_num) >= num(invRow.limit_count)) continue;

        const currencyId = num(goods.price_id || FOOD_COIN_ID);
        if (currencyId === DIAMOND_ID || (currencyId !== FOOD_COIN_ID && currencyId !== VOUCHER_ID)) continue;
        const price = num(goods.price_count);
        const balance = currencyId === FOOD_COIN_ID
          ? (wallet ? wallet.balance : await this.getItemBalance(FOOD_COIN_ID))
          : await this.getVoucherSpendable();
        if (price > 0 && balance < price) continue;

        const entry = {
          instance_id: num(item.instance_id),
          item_id: num(item.item_id),
          placement: item.placement,
          skin: { skin_id: skinId },
        };
        const change = { updated: [entry] };
        try {
          const { coinCost, voucherCost } = await this.saveLayoutWithPreview(
            num(layout.layout_id),
            String(layout.name || ''),
            change,
            wallet
          );
          item.skin = { skin_id: skinId };
          unlocked.add(skinId);
          totalApplied += 1;
          const costParts = [];
          if (coinCost > 0) costParts.push('美食金币');
          if (voucherCost > 0) costParts.push('点券');
          const costNote = costParts.length ? `（使用${costParts.join('、')}）` : '';
          this.log(`[餐厅] 解锁并应用最高装扮分皮肤${costNote}`);
          return totalApplied;
        } catch (error) {
          if (isBusyError(error)) {
            this.noteError('自动换肤', error);
            return totalApplied;
          }
          const text = String(error?.message || error || '');
          // 仅在保存回包提示 1004003/未解锁 时回退尝试一次 ShopService.BuyGoods
          if (/1004003|未解锁/.test(text) && num(goods.id) > 0 && (this.blockedShopGoods.get(num(goods.id)) || 0) <= now) {
            try {
              const curBal = currencyId === FOOD_COIN_ID
                ? (wallet ? wallet.balance : await this.getItemBalance(FOOD_COIN_ID))
                : await this.getVoucherSpendable();
              if (price <= 0 || curBal >= price) {
                await this.guard.waitAction();
                await this.client.call(SHOP_SVC, 'BuyGoods', {
                  goods_id: num(goods.id),
                  num: 1,
                  price,
                });
                if (currencyId === FOOD_COIN_ID && wallet && price > 0) {
                  wallet.balance = Math.max(0, wallet.balance - price);
                }
                await this.saveLayoutWithPreview(num(layout.layout_id), String(layout.name || ''), change, wallet);
                item.skin = { skin_id: skinId };
                unlocked.add(skinId);
                totalApplied += 1;
                const unitLabel = currencyId === VOUCHER_ID ? '点券' : '美食金币';
                this.log(`[餐厅] 购买并应用最高装扮分皮肤（使用${unitLabel}）`);
                return totalApplied;
              }
            } catch (fallbackError) {
              if (isBusyError(fallbackError)) {
                this.noteError('自动换肤', fallbackError);
                return totalApplied;
              }
              this.blockedShopGoods.set(num(goods.id), Date.now() + 30 * 60_000);
              error = fallbackError;
            }
          }
          this.blockedSkins.set(skinId, Date.now() + 30 * 60_000);
          this.noteError(`解锁换肤(#${skinId})`, error);
        }
      }
    }
    return totalApplied;
  }

  // 11b. 自动购买已解锁且未拥有的桌椅（允许美食金币 1034 与点券 1002，绝不花钻石 1004）
  async autoBuyFurniture(inventoryReply, wallet, restaurant = null) {
    if (this.isBusyPaused()) return 0;
    const level = num(restaurant?.profile?.level);
    const decorLevel = num(restaurant?.score?.decor_level);
    const now = Date.now();
    const goods = Array.isArray(inventoryReply?.furniture_goods) ? inventoryReply.furniture_goods : [];
    for (const row of goods) {
      if (!row || !row.unlocked || row.owned) continue;
      const id = num(row.id);
      if (!id || (this.blockedShopGoods.get(id) || 0) > now) continue;
      const cfg = furnitureOf(row.item_id);
      if (cfg?.furniture_type !== '桌椅') continue;
      if (num(row.limit_count) > 0 && num(row.bought_num) >= num(row.limit_count)) continue;

      const shop = shopGoodsOf(id);
      if (!shop || (restaurant && !conditionMet(shop.conds, level, decorLevel))) continue;
      const currencyId = num(shop?.price_id || row.price_id || row.currency_id || FOOD_COIN_ID);
      if (currencyId === DIAMOND_ID || (currencyId !== FOOD_COIN_ID && currencyId !== VOUCHER_ID)) continue;
      const price = num(shop?.price_count || row.price);
      if (price <= 0) continue;
      if (currencyId === FOOD_COIN_ID) {
        if (wallet.balance < price) continue;
      } else if ((await this.getVoucherSpendable()) < price) {
        continue;
      }

      await this.guard.waitAction();
      try {
        await this.client.call(SHOP_SVC, 'BuyGoods', {
          goods_id: id,
          num: 1,
          price,
        });
        if (currencyId === FOOD_COIN_ID) wallet.balance = Math.max(0, wallet.balance - price);
        const unitLabel = currencyId === VOUCHER_ID ? '点券' : '美食金币';
        this.log(`[餐厅] 自动购买桌椅：${row.name || cfg.furniture_type}（使用${unitLabel}）`);
        return 1;
      } catch (error) {
        const msg = String(error?.message || error || '');
        if (msg.includes('1004003') || msg.includes('商品未解锁') || msg.includes('1031001')) {
          this.blockedShopGoods.set(id, Date.now() + 30 * 60_000);
        }
        this.noteError(`购买家具(商品#${id})`, error);
        return 0;
      }
    }
    return 0;
  }

  // 11c. 自动扩建餐厅 & 升级家具（允许美食金币 1034 与点券 1002，绝不花钻石 1004）
  async autoBuild(restaurant, wallet) {
    const level = num(restaurant?.profile?.level);
    const decorLevel = num(restaurant?.score?.decor_level);

    const checkBuildCosts = async (costs) => {
      if (hasForbiddenDecorCost(costs)) return { ok: false, coinCost: 0, voucherCost: 0 };
      const coinCost = costs.find((c) => num(c.id) === FOOD_COIN_ID)?.count || 0;
      const voucherCost = costs.find((c) => num(c.id) === VOUCHER_ID)?.count || 0;
      if (coinCost > wallet.balance) return { ok: false, coinCost, voucherCost };
      if (voucherCost > 0) {
        const spendable = await this.getVoucherSpendable();
        if (voucherCost > spendable) return { ok: false, coinCost, voucherCost };
      }
      return { ok: true, coinCost, voucherCost };
    };

    const expansion = restaurant?.expansion || {};
    const nextExp = TABLES.expansionMap.get(num(expansion.count) + 1);
    if (nextExp && conditionMet(nextExp.conds, level, decorLevel)) {
      const costs = parseCosts(nextExp.items);
      const { ok, coinCost, voucherCost } = await checkBuildCosts(costs);
      if (ok) {
        const size = Math.max(1, num(nextExp.size) || 1);
        for (const cells of [{ x_cells: size, y_cells: 0 }, { x_cells: 0, y_cells: size }]) {
          await this.guard.waitAction();
          try {
            await this.rpc('RestaurantBuildService', 'ExpandLayout', cells);
            wallet.balance = Math.max(0, wallet.balance - coinCost);
            restaurant.expansion = { ...expansion, count: num(expansion.count) + 1 };
            this.placementBlockedUntil = 0;
            this.failedPlacementSlots.clear();
            const costParts = [];
            if (coinCost > 0) costParts.push('美食金币');
            if (voucherCost > 0) costParts.push('点券');
            this.log(`[餐厅] 自动扩建餐厅${costParts.length ? `（使用${costParts.join('、')}）` : ''}`);
            return 1;
          } catch (error) {
            if (isBusyError(error)) {
              this.noteError('自动扩建', error);
              return 0;
            }
          }
        }
      }
    }

    const furnitures = Array.isArray(restaurant?.layout?.furnitures) ? restaurant.layout.furnitures : [];
    for (const item of furnitures) {
      const cfg = furnitureOf(item.item_id);
      if (!cfg) continue;
      const curLv = num(item.level) || 1;
      const nextLv = curLv + 1;
      const hasNext = TABLES.furnitureLevels.some(
        (r) => r.furniture_type === cfg.furniture_type && num(r.level) === nextLv
      );
      if (!hasNext) continue;

      const sameType = furnitures.filter(
        (other) => furnitureOf(other.item_id)?.furniture_type === cfg.furniture_type
      );
      const upgraded = sameType.filter((other) => num(other.level) >= nextLv).length;
      const needs = TABLES.furnitureLevelNeeds.filter(
        (r) => r.furniture_type === cfg.furniture_type && num(r.level) === nextLv
      );
      const need = needs.find((r) => num(r.count) === upgraded + 1) || needs[upgraded] || needs[0];
      if (!need || !conditionMet(need.cond, level, decorLevel)) continue;

      const costs = parseCosts(need.items_need);
      const { ok, coinCost, voucherCost } = await checkBuildCosts(costs);
      if (!ok) continue;

      await this.guard.waitAction();
      try {
        const reply = await this.rpc('RestaurantBuildService', 'UpgradeFurniture', {
          instance_id: num(item.instance_id),
        });
        wallet.balance = Math.max(0, wallet.balance - coinCost);
        item.level = num(reply?.furniture?.level) || nextLv;
        const costParts = [];
        if (coinCost > 0) costParts.push('美食金币');
        if (voucherCost > 0) costParts.push('点券');
        this.log(`[餐厅] 自动升级家具：${cfg.furniture_type}${costParts.length ? `（使用${costParts.join('、')}）` : ''}`);
        return 1;
      } catch (error) {
        if (isBusyError(error)) {
          this.noteError('自动升级家具', error);
          return 0;
        }
      }
    }
    return 0;
  }

  async runRoutine() {
    if (!this.isUnlocked()) return 0;
    if (this.isBusyPaused()) return 0;

    let entered = false;
    let totalOps = 0;
    try {
      const sceneReply = await this.client.switchScene(3);
      entered = true;
      this.lastRunAt = Date.now();

      let restaurant = null;
      if (sceneReply?.restaurant_scene_ext_data) {
        const ExtType = this.client.tryLookup('gamepb.globalscenepb.RestaurantSceneExtData');
        if (ExtType) {
          restaurant = ExtType.decode(sceneReply.restaurant_scene_ext_data)?.restaurant || null;
        }
      }
      if (!restaurant) {
        const reply = await this.rpc('RestaurantService', 'GetRestaurant', {});
        restaurant = reply?.restaurant || null;
      }
      if (!restaurant) return 0;
      if (num(restaurant?.profile?.level) > 0) this.lastKnownLevel = num(restaurant.profile.level);

      const summary = [];
      let cachedRecipeOverview = null;
      const getRecipeOverviewOnce = async () => {
        if (cachedRecipeOverview !== null) return cachedRecipeOverview;
        cachedRecipeOverview = await this.getRecipeOverview();
        return cachedRecipeOverview;
      };

      let initialOrderActivity = (restaurant?.open_orders || []).length > 0;
      if (!this.isBusyPaused()) {
        try {
          const n = await this.autoOrders(restaurant);
          if (n > 0) {
            summary.push('上菜/结账');
            totalOps += n;
            initialOrderActivity = true;
          }
        } catch (e) { this.noteError('上菜/结账', e); }
      }
      if (!this.isBusyPaused()) {
        try {
          const emptyCount = this.countEmptySlots(restaurant);
          if (emptyCount > 0) {
            const listed = await this.autoListEmptySlots(restaurant, await getRecipeOverviewOnce());
            if (listed > 0) { summary.push('上架'); totalOps += listed; }
          }
        } catch (e) { this.noteError('自动上架', e); }
        try {
          const replaced = await this.autoSelectBestDishes(restaurant, await getRecipeOverviewOnce());
          if (replaced > 0) { summary.push('换菜'); totalOps += replaced; }
        } catch (e) { this.noteError('自动换菜', e); }
        try {
          const threshold = Math.max(1, Math.min(100, Number(CONFIG.farm.restaurantRestockThresholdPercent || 50)));
          const n = await this.autoRestock(restaurant, threshold);
          if (n > 0) { summary.push('补货'); totalOps += n; }
        } catch (e) { this.noteError('补货', e); }
      }
      if (!this.isBusyPaused()) {
        try {
          const name = await this.autoResearch(await getRecipeOverviewOnce(), num(restaurant?.profile?.level));
          if (name) { summary.push(`研发${name}`); totalOps += 1; }
        } catch (e) { this.noteError('研发', e); }
      }
      if (!this.isBusyPaused()) {
        try {
          const n = await this.autoCleanOwn(restaurant);
          if (n > 0) { summary.push('清自家垃圾/道具'); totalOps += n; }
        } catch (e) { this.noteError('清理自家', e); }
      }
      if (!this.isBusyPaused()) {
        try {
          const n = await this.autoStaffClaim();
          if (n > 0) { summary.push('领兼职工资'); totalOps += n; }
        } catch (e) { this.noteError('领兼职工资', e); }
      }
      if (!this.isBusyPaused()) {
        try {
          const n = await this.autoHire(restaurant);
          if (n > 0) { summary.push('排班/雇佣'); totalOps += n; }
        } catch (e) { this.noteError('排班/雇佣', e); }
      }
      if (!this.isBusyPaused()) {
        try {
          const n = await this.autoBuyChefVoucherGoods();
          if (n > 0) { summary.push('厨神券购买'); totalOps += n; }
        } catch (e) { this.noteError('厨神券购买', e); }
      }
      if (!this.isBusyPaused()) {
        try {
          const n = await this.autoUseTakeout();
          if (n > 0) { summary.push('使用外卖'); totalOps += n; }
        } catch (e) { this.noteError('使用外卖', e); }
      }
      if (!this.isBusyPaused()) {
        try {
          const n = await this.autoUseDecorItems();
          if (n > 0) { summary.push('摆放餐厅装饰'); totalOps += n; }
        } catch (e) { this.noteError('摆放餐厅装饰', e); }
      }
      if (!this.isBusyPaused()) {
        try {
          const n = await this.claimEvents();
          if (n > 0) { summary.push('活动领奖'); totalOps += n; }
        } catch (e) { this.noteError('活动领奖', e); }
      }
      if (!this.isBusyPaused()) {
        try {
          const n = await this.claimTasks();
          if (n > 0) { summary.push('任务领奖'); totalOps += n; }
        } catch (e) { this.noteError('任务领奖', e); }
      }
      if (!this.isBusyPaused()) {
        try {
          const n = await this.claimDailyGift();
          if (n > 0) { summary.push('每日礼包'); totalOps += n; }
        } catch (e) { this.noteError('每日礼包', e); }
      }
      if (!this.isBusyPaused()) {
        try {
          const n = await this.claimShareGift();
          if (n > 0) { summary.push('分享礼包'); totalOps += n; }
        } catch (e) { this.noteError('分享礼包', e); }
      }
      if (!this.isBusyPaused()) {
        try {
          const n = await this.autoBuyVoucherDecor();
          if (n > 0) { summary.push('点券购装扮'); totalOps += n; }
        } catch (e) { this.noteError('点券购装扮', e); }
      }
      if (!this.isBusyPaused()) {
        try {
          let buildCount = 0;
          const wallet = { balance: await this.getItemBalance(FOOD_COIN_ID) };
          let inventoryReply = null;
          try {
            inventoryReply = await this.rpc('RestaurantBuildService', 'GetBuildInventory', {});
          } catch (e) {
            this.noteError('读取建筑库存', e);
          }
          if (inventoryReply && !this.isBusyPaused()) {
            // 先一次性摆清仓库中所有未摆放桌椅，再统一换最高装扮分皮肤（新摆桌椅当轮直接换好）
            const placed = await this.autoPlaceFurniture(restaurant, inventoryReply, wallet);
            buildCount += placed;
            if (!placed && Date.now() >= this.placementBlockedUntil && !this.isBusyPaused()) {
              const bought = await this.autoBuyFurniture(inventoryReply, wallet, restaurant);
              if (bought) {
                buildCount += bought;
                try {
                  inventoryReply = await this.rpc('RestaurantBuildService', 'GetBuildInventory', {});
                  buildCount += await this.autoPlaceFurniture(restaurant, inventoryReply, wallet);
                } catch (e) {
                  this.noteError('读取建筑库存', e);
                }
              }
            }
            if (!this.isBusyPaused()) {
              buildCount += await this.autoApplyBestSkins(restaurant, inventoryReply, wallet);
            }
          }
          for (let round = 0; round < MAX_BUILD_ROUNDS && !this.isBusyPaused(); round++) {
            const moved = await this.autoBuild(restaurant, wallet);
            if (!moved) break;
            buildCount += moved;
            await sleep(200);
          }
          if (buildCount > 0) {
            summary.push('装修推进');
            totalOps += buildCount;
          }
        } catch (e) {
          this.noteError('自动装修', e);
        }
      }

      // 订单多轮复查（最多 3 轮，避免请求风暴；仅在当前存在在途订单或刚处理过订单时执行）
      if (initialOrderActivity && !this.isBusyPaused()) {
        let extraOrders = 0;
        for (let round = 0; round < MAX_ORDER_POLL_ROUNDS && !this.isBusyPaused(); round++) {
          await sleep(1500);
          try {
            const latest = (await this.rpc('RestaurantService', 'GetRestaurant', {}))?.restaurant || null;
            if (!latest) break;
            restaurant = latest;
            const n = await this.autoOrders(latest);
            if (n > 0) {
              extraOrders += n;
              totalOps += n;
            }
            if (!Array.isArray(latest.open_orders) || latest.open_orders.length === 0) break;
          } catch (e) {
            this.noteError('上菜/结账', e);
            break;
          }
        }
        if (extraOrders > 0) summary.push('复查上菜/结账');
      }

      if (summary.length > 0) {
        this.log('[餐厅] 已处理');
      }
    } catch (e) {
      this.noteError('巡查', e);
    } finally {
      if (entered && this.client.isConnected()) {
        await this.client.switchScene(1).catch((e) => {
          this.log(`[餐厅] 切回农场场景失败: ${e.message}`, 'WARN');
        });
      }
    }
    return totalOps;
  }

  // 独立好友餐厅巡查（对齐好友农场 / 好友牧场：偷师、蹭饭、帮清理垃圾，结束后切回农场场景 1）
  async runFriendRestaurantRoutine() {
    if (!this.isUnlocked()) return 0;
    if (this.isBusyPaused()) return 0;

    let entered = false;
    let totalOps = 0;
    try {
      const sceneReply = await this.client.switchScene(3);
      entered = true;
      let restaurantLevel = this.lastKnownLevel;
      if (sceneReply?.restaurant_scene_ext_data) {
        const ExtType = this.client.tryLookup('gamepb.globalscenepb.RestaurantSceneExtData');
        if (ExtType) {
          const lv = num(ExtType.decode(sceneReply.restaurant_scene_ext_data)?.restaurant?.profile?.level);
          if (lv > 0) {
            restaurantLevel = lv;
            this.lastKnownLevel = lv;
          }
        }
      }

      const friends = await this.getFilteredFriends();
      const summary = [];

      if (!this.isBusyPaused()) {
        try {
          const studyRes = await this.autoStudy(friends, restaurantLevel);
          if (studyRes) {
            summary.push(`偷师(${studyRes})`);
            totalOps += 1;
          }
        } catch (e) {
          this.noteError('好友餐厅偷师', e);
        }
      }

      if (!this.isBusyPaused()) {
        try {
          const { mooched, helped, trashed } = await this.autoFriendSocial(friends);
          if (mooched > 0) { totalOps += mooched; }
          if (helped > 0) { totalOps += helped; }
          if (trashed > 0) { totalOps += trashed; }
        } catch (e) {
          this.noteError('好友餐厅互动', e);
        }
      }
      if (totalOps > 0) {
        this.log('[好友餐厅] 巡查完');
      }
    } catch (e) {
      this.noteError('好友餐厅巡查', e);
    } finally {
      if (entered && this.client.isConnected()) {
        await this.client.switchScene(1).catch((e) => {
          this.log(`[好友餐厅] 切回农场场景失败: ${e.message}`, 'WARN');
        });
      }
    }
    return totalOps;
  }
}
