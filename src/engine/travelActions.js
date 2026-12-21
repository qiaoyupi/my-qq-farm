import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../../config.js';

const TRAVEL_SVC = 'gamepb.travelpb.TravelService';
const DOG_SVC = 'gamepb.dogpb.DogService';
const ACTIVITY_SVC = 'gamepb.activitypb.ActivityService';
const CARDBOOK_SVC = 'gamepb.cardbookpb.CardBookService';

const CHUANSHU_ACTIVITY_ID = 2026122501;
const TRAVEL_INTERVAL_MS = 10 * 60 * 1000;
const BOOK_CHECK_INTERVAL_MS = 30 * 60 * 1000;

let cachedCatalog = null;

function loadTravelCatalog() {
  if (cachedCatalog) return cachedCatalog;
  const filePath = path.resolve(process.cwd(), 'data', 'travel-2026122501.json');
  if (!fs.existsSync(filePath)) {
    cachedCatalog = { dogs: [], foods: [], toys: [], cards: [], cities: [], collection_rewards: [] };
    return cachedCatalog;
  }
  cachedCatalog = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  return cachedCatalog;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function str(v) {
  return String(v ?? '');
}

function unpackVarints(bytes) {
  if (!bytes || !bytes.length) return [];
  const raw = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const out = [];
  let value = 0;
  let shift = 0;
  for (const byte of raw) {
    value += (byte & 0x7f) * 2 ** shift;
    if (byte & 0x80) {
      shift += 7;
      if (shift > 35) break;
      continue;
    }
    out.push(value);
    value = 0;
    shift = 0;
  }
  return out;
}

export class TravelActions {
  constructor(client, guard, logFn = (m) => console.log(m)) {
    this.client = client;
    this.guard = guard;
    this.log = logFn;
    this.lastRunAt = 0;
    this.lastBookCheckAt = 0;
    this.initialClaimed = false;
    this.claimedSettleKeys = new Set();
    this.claimedBookTargets = new Set();
  }

  async runRoutine() {
    if (!CONFIG.farm.autoPetTravel) return;
    if (Date.now() - this.lastRunAt < TRAVEL_INTERVAL_MS) return;
    this.lastRunAt = Date.now();

    const catalog = loadTravelCatalog();
    const summary = { initial: 0, letters: 0, settle: 0, pass: 0, cards: 0, book: 0, bought: 0, trip: 0, guard: 0 };

    let data = await this.fetchTravelInfo();
    if (!data) return;

    // 1. 领初始见面礼（幂等，进程内领过或服务端返 1049017 后不再重复发）
    if (!this.initialClaimed) {
      const starterKnown = data.field_10 != null;
      const starterPending = num(data.field_10?.pending) === 1;
      if (!starterKnown || starterPending) {
        await this.guard.waitAction();
        try {
          const rep = await this.client.call(TRAVEL_SVC, 'ClaimInitialItem', {});
          this.initialClaimed = true;
          summary.initial++;
          if (rep?.data) data = rep.data;
        } catch (e) {
          if (/1049017|已领取/.test(e.message)) {
            this.initialClaimed = true;
          }
        }
      } else {
        this.initialClaimed = true;
      }
    }

    // 2. 收宠物寄回来的信（最多 5 封）
    for (let i = 0; i < 5; i++) {
      const pending = (data.letters || []).filter((l) => num(l.state) === 1);
      if (pending.length === 0) break;
      await this.guard.waitAction();
      try {
        await this.client.call(TRAVEL_SVC, 'ClaimLetter', { letter_state: 1 });
        summary.letters++;
        await this.guard.waitAction();
        data = (await this.fetchTravelInfo()) || data;
      } catch (e) {
        this.log(`[宠物旅行] 领信失败: ${e.message}`, 'WARN');
        break;
      }
    }

    // 3. 领游历结算
    let settleCleared = false;
    if (this.isSettlePending(data)) {
      await this.guard.waitAction();
      const res = await this.claimSettleOnce();
      if (res.claimed) summary.settle++;
      if (res.ok) {
        settleCleared = true;
        if (res.data) data = res.data;
        else data = (await this.fetchTravelInfo()) || data;
      }
    }

    // 4. 领「川蜀纪行」战令奖励（ActivityService.List + Operate 76）
    summary.pass += await this.claimChuanshuPass();

    // 5. 收好友赠送的明信片（CardBookService.GetCardInbox -> ClaimCardGift）
    summary.cards += await this.claimCardGifts();

    // 6. 低频检查四川明信片图鉴进度奖励（每 30 分钟最多一次）
    if (Date.now() - this.lastBookCheckAt >= BOOK_CHECK_INTERVAL_MS) {
      this.lastBookCheckAt = Date.now();
      summary.book += await this.claimBookProgress(catalog);
    }

    // 7. 自动派宠物犬出游
    if (!this.isTraveling(data) && (settleCleared || !this.isSettlePending(data))) {
      await this.autoStartTrip(data, catalog, summary);
    }

    const parts = [];
    if (summary.initial) parts.push(`见面礼 ${summary.initial}`);
    if (summary.letters) parts.push(`领信 ${summary.letters}`);
    if (summary.settle) parts.push(`结算 ${summary.settle}`);
    if (summary.pass) parts.push(`川蜀战令 ${summary.pass}`);
    if (summary.cards) parts.push(`收赠卡 ${summary.cards}`);
    if (summary.book) parts.push(`图鉴奖励 ${summary.book}`);
    if (summary.bought) parts.push(`买食物 ${summary.bought}`);
    if (summary.trip) parts.push(`出发 ${summary.trip}`);
    if (summary.guard) parts.push(`换岗看护 ${summary.guard}`);

    if (parts.length > 0) {
      this.log(`[宠物旅行] 完成: ${parts.join('，')}`);
    }
  }

  async fetchTravelInfo() {
    try {
      const rep = await this.client.call(TRAVEL_SVC, 'GetTravelInfo', {});
      const data = rep?.data || null;
      if (data) this.noteSettleState(data);
      return data;
    } catch (e) {
      this.log(`[宠物旅行] 读取旅行状态失败: ${e.message}`, 'WARN');
      return null;
    }
  }

  async readGuardDogId() {
    try {
      const rep = await this.client.call(DOG_SVC, 'GetDogInfo', {});
      const id = str(rep?.current_dog_id || 0);
      return id === '0' ? '' : id;
    } catch {
      return '';
    }
  }

  isTraveling(data) {
    const trip = data?.trip || {};
    const states = Array.isArray(trip.dog_states) ? trip.dog_states : [];
    if (states.some((s) => num(s.state) === 2)) return true;
    const begin = num(trip.begin_time) || num(trip.field_3);
    const end = num(trip.end_time) || num(trip.field_4);
    if (begin <= 0 || end <= 0) return false;
    if (end <= begin) return true;
    return end > Math.floor(Date.now() / 1000);
  }

  settleKey(data) {
    const cities = Array.isArray(data?.settle?.cities) ? data.settle.cities : [];
    if (cities.length > 0) {
      return cities.map((c) => `${str(c.city_id)}:${str(c.end_time)}:${num(c.field_3)}`).join('|');
    }
    const pending = data?.pending || {};
    const pCities = unpackVarints(pending.cities);
    const pEvents = unpackVarints(pending.events);
    const pRewards = (pending.rewards || []).length;
    if (!pCities.length && !pEvents.length && !pRewards) return '';
    const begin = num(data?.trip?.begin_time) || num(data?.trip?.field_3);
    return `pending:${pCities.join(',')}:${begin}`;
  }

  noteSettleState(data) {
    const flagLen = data?.settle?.field_1 ? data.settle.field_1.length : 0;
    if (flagLen > 0 || num(data?.status) <= 0) {
      const key = this.settleKey(data);
      if (key) this.claimedSettleKeys.add(key);
    }
  }

  isSettlePending(data) {
    if (!data) return false;
    const flagLen = data.settle?.field_1 ? data.settle.field_1.length : 0;
    if (flagLen > 0) return false;
    if (num(data.status) <= 0) return false;
    if (this.isTraveling(data)) return false;
    const key = this.settleKey(data);
    if (key && this.claimedSettleKeys.has(key)) return false;
    return true;
  }

  async claimSettleOnce() {
    try {
      const rep = await this.client.call(TRAVEL_SVC, 'ClaimSettle', {});
      const data = rep?.data || null;
      if (data) {
        const key = this.settleKey(data);
        if (key) this.claimedSettleKeys.add(key);
      }
      return { ok: true, claimed: true, data };
    } catch (e) {
      if (/1049013|没有可领取的结算/.test(e.message)) {
        const data = await this.fetchTravelInfo();
        if (data) {
          const key = this.settleKey(data);
          if (key) this.claimedSettleKeys.add(key);
        }
        return { ok: true, claimed: false, data };
      }
      this.log(`[宠物旅行] 领结算失败: ${e.message}`, 'WARN');
      return { ok: false, claimed: false, data: null };
    }
  }

  async claimChuanshuPass() {
    try {
      const listRep = await this.client.call(
        ACTIVITY_SVC,
        'List',
        { game_scene_id: 1 },
        10000,
        {
          reqType: 'gamepb.activitypb.ActivityListRequest',
          respType: 'gamepb.activitypb.ActivityListReply',
        }
      );

      // BFS 查找 2026122501 川蜀纪行节点
      const queue = [...(listRep?.activities || [])];
      let target = null;
      while (queue.length > 0) {
        const node = queue.shift();
        if (!node) continue;
        if (num(node.activity?.activity_id) === CHUANSHU_ACTIVITY_ID) {
          target = node;
          break;
        }
        if (Array.isArray(node.children)) queue.push(...node.children);
      }

      const tiers = target?.growth_fund?.tiers || [];
      const claimable = tiers.filter((t) => num(t.state) === 2);
      if (claimable.length === 0) return 0;

      await this.guard.waitAction();
      await this.client.call(
        ACTIVITY_SVC,
        'Operate',
        { activity_id: CHUANSHU_ACTIVITY_ID, operate_type: 76 },
        10000,
        {
          reqType: 'gamepb.travelpb.GrowthFundOperateRequest',
          respType: 'gamepb.activitypb.ActivityOperateReply',
        }
      );
      return claimable.length;
    } catch {
      return 0;
    }
  }

  async claimCardGifts() {
    let claimed = 0;
    for (let i = 0; i < 5; i++) {
      try {
        const inbox = await this.client.call(CARDBOOK_SVC, 'GetCardInbox', {});
        const gifts = (inbox?.messages || []).filter((m) => num(m.kind) === 1 && m.message);
        if (gifts.length === 0) break;
        await this.guard.waitAction();
        await this.client.call(CARDBOOK_SVC, 'ClaimCardGift', { message: gifts[0].message });
        claimed++;
      } catch {
        break;
      }
    }
    return claimed;
  }

  async claimBookProgress(catalog) {
    let claimed = 0;
    try {
      const book = await this.client.call(
        CARDBOOK_SVC,
        'GetCardBook',
        {},
        10000,
        { rawBody: Buffer.from([0x08, 0x01, 0x10, 0x00]) }
      );
      const ownedCards = new Set(
        (book?.cards || []).filter((c) => num(c.count) > 0).map((c) => str(c.card_id))
      );
      const rewards = catalog.collection_rewards || [];
      const serverClaimed = new Set(this.claimedBookTargets);

      for (const album of book?.albums || []) {
        if (num(album.book) !== 1) continue;
        for (const rawIdx of album.claimed || []) {
          const idx = num(rawIdx);
          const byIndex = rewards[idx - 1];
          if (byIndex?.target) serverClaimed.add(num(byIndex.target));
        }
      }

      const claimable = rewards
        .map((r) => num(r.target))
        .filter((t) => t > 0 && ownedCards.size >= t && !serverClaimed.has(t));

      for (const target of claimable) {
        await this.guard.waitAction();
        try {
          const rep = await this.client.call(
            CARDBOOK_SVC,
            'ClaimBookProgressReward',
            {},
            10000,
            { rawBody: Buffer.from([0x08, 0x00, 0x10, 0x01]) }
          );
          this.claimedBookTargets.add(target);
          for (const rawIdx of rep?.album?.claimed || []) {
            const byIndex = rewards[num(rawIdx) - 1];
            if (byIndex?.target) this.claimedBookTargets.add(num(byIndex.target));
          }
          claimed++;
        } catch (e) {
          if (/1000032|已领取|已领过/.test(e.message)) {
            this.claimedBookTargets.add(target);
          }
          break;
        }
      }
    } catch {
      // 图鉴未解锁或读取失败跳过
    }
    return claimed;
  }

  buildDogList(data, catalog, guardDogId) {
    const nowSec = Math.floor(Date.now() / 1000);
    const ownedMap = new Map((data?.trip?.owned_dogs || []).map((s) => [str(s.dog_id), num(s.state)]));
    const stateMap = new Map((data?.trip?.dog_states || []).map((s) => [str(s.dog_id), num(s.state)]));
    return (catalog.dogs || [])
      .map((d) => {
        const id = str(d.dog_id);
        const restEnd = ownedMap.get(id) || 0;
        const state = stateMap.get(id) ?? 0;
        return {
          id,
          name: d.name || id,
          speed: num(d.speed),
          unlocked: ownedMap.has(id),
          state,
          restRemainingSec: Math.max(0, restEnd - nowSec),
          guarding: guardDogId === id,
        };
      })
      .filter((d) => d.unlocked)
      .sort((a, b) => b.speed - a.speed || num(b.id) - num(a.id));
  }

  canTravelIgnoringGuard(dog) {
    if (!dog || !dog.unlocked) return false;
    if (dog.state === 2 || dog.state === 3 || dog.state === 4) return false;
    if (dog.restRemainingSec > 0) return false;
    return dog.state === 0;
  }

  pickFood(data, catalog) {
    const entryMap = new Map((data?.foods || []).map((e) => [str(e.food_id), e]));
    const stockMap = new Map((data?.remaining || []).map((r) => [str(r.id), num(r.count)]));
    const foods = (catalog.foods || [])
      .map((f) => {
        const id = str(f.food_id);
        const entry = entryMap.get(id);
        return {
          id,
          name: f.name || id,
          level: num(f.level),
          rarity: num(f.rarity),
          unlocked: entry ? num(entry.unlocked) === 1 : false,
          owned: stockMap.get(id) || 0,
          goodsId: num(f.shop?.goods_id || entry?.entry_id || 0),
          currencyId: str(f.shop?.currency_id || ''),
        };
      })
      .filter((f) => f.unlocked)
      .sort((a, b) => b.level - a.level || b.rarity - a.rarity || num(b.id) - num(a.id));

    for (const f of foods) {
      if (f.owned > 0) return f;
      if (CONFIG.farm.travelBuyFoodGold && f.goodsId > 0 && f.currencyId === '1001') {
        return f;
      }
    }
    return null;
  }

  pickToy(data, catalog) {
    const stockMap = new Map((data?.remaining || []).map((r) => [str(r.id), num(r.count)]));
    return (
      (catalog.toys || [])
        .map((t) => ({
          id: str(t.toy_id),
          name: t.name || str(t.toy_id),
          rarity: num(t.rarity),
          count: stockMap.get(str(t.toy_id)) || 0,
        }))
        .filter((t) => t.count > 0)
        .sort((a, b) => b.rarity - a.rarity || num(b.id) - num(a.id))[0] || null
    );
  }

  async autoStartTrip(initialData, catalog, summary) {
    let data = initialData;
    let guardDogId = await this.readGuardDogId();
    const guardBefore = guardDogId;
    let withdrawnDogId = '';

    // 1. 选出游犬（支持临时收回守护犬）
    let chosenDog = null;
    const triedWithdraw = new Set();
    for (let round = 0; round < 6; round++) {
      const dogs = this.buildDogList(data, catalog, guardDogId);
      let withdrew = false;
      for (const dog of dogs) {
        if (!this.canTravelIgnoringGuard(dog)) continue;
        if (!dog.guarding) {
          chosenDog = dog;
          break;
        }
        if (!CONFIG.farm.travelGuardSwap || triedWithdraw.has(dog.id)) continue;
        triedWithdraw.add(dog.id);
        await this.guard.waitAction();
        try {
          await this.client.call(DOG_SVC, 'WithdrawDog', {});
          withdrawnDogId = dog.id;
          guardDogId = '';
          await this.guard.waitAction();
          data = (await this.fetchTravelInfo()) || data;
          withdrew = true;
          break;
        } catch (e) {
          this.log(`[宠物旅行] 收回守护犬失败: ${e.message}`, 'WARN');
          return;
        }
      }
      if (chosenDog || !withdrew) break;
    }

    if (!chosenDog) {
      // 如果收回了守护犬但最终没出发，立刻恢复守护位
      if (withdrawnDogId && !guardDogId) {
        await this.guard.waitAction();
        await this.client.call(DOG_SVC, 'DeployDog', { dog_id: num(withdrawnDogId) }).catch(() => {});
      }
      return;
    }

    // 2. 选食物（没库存且允许金币购买时买 1 份）
    let food = this.pickFood(data, catalog);
    if (!food) {
      if (withdrawnDogId && !guardDogId) {
        await this.guard.waitAction();
        await this.client.call(DOG_SVC, 'DeployDog', { dog_id: num(withdrawnDogId) }).catch(() => {});
      }
      return;
    }

    if (food.owned <= 0) {
      if (!CONFIG.farm.travelBuyFoodGold || !food.goodsId || food.currencyId !== '1001') return;
      await this.guard.waitAction();
      try {
        await this.client.call(
          TRAVEL_SVC,
          'BuyGoods',
          { goods_id: food.goodsId, num: 1 },
          10000,
          {
            reqType: 'gamepb.shoppb.BuyGoodsRequest',
            respType: 'gamepb.shoppb.BuyGoodsReply',
            tolerantDecode: true,
          }
        );
        summary.bought++;
        await this.guard.waitAction();
        data = (await this.fetchTravelInfo()) || data;
      } catch (e) {
        this.log(`[宠物旅行] 购买行囊食物失败: ${e.message}`, 'WARN');
        if (withdrawnDogId && !guardDogId) {
          await this.client.call(DOG_SVC, 'DeployDog', { dog_id: num(withdrawnDogId) }).catch(() => {});
        }
        return;
      }
    }

    // 3. 选玩具并出发（撞 1049003 时自动补领结算重发一次）
    const toy = this.pickToy(data, catalog);
    const payload = {
      food: { id: num(food.id), count: 1 },
      dog_id: num(chosenDog.id),
      companion_uid: 0,
      companion_flag: 0,
      invite_code: '',
    };
    if (toy) payload.toy = { id: num(toy.id), count: 1 };

    await this.guard.waitAction();
    try {
      await this.client.call(TRAVEL_SVC, 'PlaceItem', payload);
      summary.trip++;
      this.log(
        `[宠物旅行] 已出发: ${chosenDog.name} 带「${food.name}」${toy ? ` + 「${toy.name}」` : ''}`
      );
    } catch (e) {
      if (/1049003/.test(e.message)) {
        const settled = await this.claimSettleOnce();
        if (settled.claimed) {
          summary.settle++;
          await this.guard.waitAction();
          await this.client.call(TRAVEL_SVC, 'PlaceItem', payload).then(() => {
            summary.trip++;
            this.log(`[宠物旅行] 补领结算后已出发: ${chosenDog.name} 带「${food.name}」`);
          }).catch((e2) => {
            this.log(`[宠物旅行] 补领结算后出发仍失败: ${e2.message}`, 'WARN');
          });
        }
      } else {
        this.log(`[宠物旅行] 出发失败: ${e.message}`, 'WARN');
        if (withdrawnDogId && !guardDogId) {
          await this.client.call(DOG_SVC, 'DeployDog', { dog_id: num(withdrawnDogId) }).catch(() => {});
        }
        return;
      }
    }

    // 4. 出发成功后，若农场守护位空缺，派另一只狗接替看护
    if (CONFIG.farm.travelGuardSwap && (!guardBefore || withdrawnDogId)) {
      await this.guard.waitAction();
      const freshGuard = await this.readGuardDogId();
      if (!freshGuard) {
        const freshData = (await this.fetchTravelInfo()) || data;
        const dogs = this.buildDogList(freshData, catalog, '');
        const replacement = dogs.find(
          (d) => d.id !== chosenDog.id && d.state !== 2 && d.state !== 4
        );
        if (replacement) {
          await this.guard.waitAction();
          await this.client
            .call(DOG_SVC, 'DeployDog', { dog_id: num(replacement.id) })
            .then(() => {
              summary.guard++;
              this.log(`[宠物旅行] 已派「${replacement.name}」接替农场看护`);
            })
            .catch(() => {});
        }
      }
    }
  }
}
