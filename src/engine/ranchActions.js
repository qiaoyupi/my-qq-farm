import { CONFIG } from '../../config.js';
import { fetchFriends } from './friendList.js';

const ANIMAL_SVC = 'gamepb.animalpb.AnimalService';
const RANCH_SVC = 'gamepb.animalpb.RanchService';
const HOMESTEAD_SVC = 'gamepb.homesteadpb.HomesteadService';
const FEED_SVC = 'gamepb.homesteadpb.FeedMachineService';
const ITEM_SVC = 'gamepb.itempb.ItemService';
const TASK_SVC = 'gamepb.taskpb.TaskService';
const FRIEND_SVC = 'gamepb.friendpb.FriendService';
const VISIT_SVC = 'gamepb.visitpb.VisitService';
const FRIEND_SCAN_INTERVAL_MS = 10 * 60 * 1000;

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

    const facilities = cells?.facilities || [];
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

    // 4. 自动往牧草机补充牧草 (item_id=7001) & 出售牧场产物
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

    if (bag) {
      const physicalItems = bag.physical_items || [];
      const grassItem = physicalItems.find((it) => Number(it.id) === 7001 && !it.is_locked);
      let grassAvail = Number(grassItem?.count || 0);

      if (grassAvail > 0) {
        for (const f of facilities) {
          if (f.module_type !== 8 || f.state !== 1 || !f.feed_machine) continue;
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

    // 5. 领取牧场任务奖励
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
