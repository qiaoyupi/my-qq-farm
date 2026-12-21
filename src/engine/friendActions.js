import { CONFIG } from '../../config.js';

const FRIEND_SVC = 'gamepb.friendpb.FriendService';
const VISIT_SVC = 'gamepb.visitpb.VisitService';
const PLANT_SVC = 'gamepb.plantpb.PlantService';
const PHASE_MATURE = 6;

function toMs(ts) {
  const n = Number(ts || 0);
  if (!n) return 0;
  return n > 1e12 ? n : n * 1000;
}

export class FriendActions {
  constructor(client, guard, logFn = (m) => console.log(m)) {
    this.client = client;
    this.guard = guard;
    this.log = logFn;
    this.lastRunAt = 0;
  }

  async runRoutine() {
    if (!CONFIG.farm.autoAcceptFriends && !CONFIG.farm.helpFriends && !CONFIG.farm.stealFriends) {
      return;
    }

    // 好友巡查最低间隔 10 分钟，避免频繁串门触发风控
    if (Date.now() - this.lastRunAt < 10 * 60 * 1000) return;
    this.lastRunAt = Date.now();

    if (CONFIG.farm.autoAcceptFriends) {
      await this.acceptApplications().catch((e) => this.log(`处理好友申请失败: ${e.message}`, 'WARN'));
    }

    if (!CONFIG.farm.helpFriends && !CONFIG.farm.stealFriends) return;

    let friends = [];
    try {
      const rep = await this.client.call(
        FRIEND_SVC,
        'GetAll',
        { global_scene_id: 1 },
        10000,
        {
          reqType: 'gamepb.friendpb.GetAllFriendsRequest',
          respType: 'gamepb.friendpb.GetAllFriendsReply',
        }
      );
      friends = rep?.game_friends || rep?.friends || [];
    } catch (e) {
      this.log(`获取好友列表失败: ${e.message}`, 'WARN');
      return;
    }

    let helpCount = 0;
    let stealCount = 0;
    const nowMs = Date.now();

    for (const f of friends) {
      const gid = Number(f?.gid || 0);
      if (gid <= 0 || gid === this.client.gid) continue;

      await this.guard.waitAction();
      try {
        const enter = await this.client.call(
          VISIT_SVC,
          'Enter',
          { host_gid: gid, reason: 2 },
          10000,
          {
            reqType: 'gamepb.visitpb.VisitEnterRequest',
            respType: 'gamepb.visitpb.VisitEnterReply',
          }
        );

        const lands = enter?.lands || [];
        const waterIds = [];
        const farmIds = [];
        const stealIds = [];

        for (const l of lands) {
          if (!l?.unlocked || !l?.plant || Number(l.plant.id || 0) === 0) continue;
          const plant = l.plant;
          const id = Number(l.id);
          const phases = plant.phases || [];
          let currentPhase = 0;
          let hasDry = false;
          let hasWeed = false;
          let hasInsect = false;

          for (const p of phases) {
            const beginMs = toMs(p.begin_time);
            if (beginMs > 0 && beginMs <= nowMs) {
              currentPhase = p.phase;
              if (toMs(p.dry_time) > 0 && toMs(p.dry_time) <= nowMs) hasDry = true;
              if (toMs(p.weeds_time) > 0 && toMs(p.weeds_time) <= nowMs) hasWeed = true;
              if (toMs(p.insect_time) > 0 && toMs(p.insect_time) <= nowMs) hasInsect = true;
            }
          }

          if (CONFIG.farm.helpFriends) {
            if (Number(plant.dry_num || 0) > 0 || hasDry) waterIds.push(id);
            if ((plant.weed_owners?.length || 0) > 0 || (plant.insect_owners?.length || 0) > 0 || hasWeed || hasInsect) {
              farmIds.push(id);
            }
          }
          if (CONFIG.farm.stealFriends && currentPhase === PHASE_MATURE && plant.stealable) {
            stealIds.push(id);
          }
        }

        if (waterIds.length > 0) {
          await this.guard.waitAction();
          await this.client.call(PLANT_SVC, 'WaterLand', { land_ids: waterIds, host_gid: gid }).catch(() => {});
          helpCount += waterIds.length;
        }
        if (farmIds.length > 0) {
          await this.guard.waitAction();
          await this.client
            .call(PLANT_SVC, 'Farming', { land_ids: farmIds, host_gid: gid, field_3: 0, field_4: 2 })
            .catch(() => {});
          helpCount += farmIds.length;
        }
        if (stealIds.length > 0) {
          await this.guard.waitAction();
          await this.client
            .call(PLANT_SVC, 'Harvest', { land_ids: stealIds, host_gid: gid, is_all: false })
            .catch(() => {});
          stealCount += stealIds.length;
        }
      } catch {
        // 单个好友访问失败跳过
      } finally {
        await this.client
          .call(
            VISIT_SVC,
            'Leave',
            { host_gid: gid },
            5000,
            {
              reqType: 'gamepb.visitpb.VisitLeaveRequest',
              respType: 'gamepb.visitpb.VisitLeaveReply',
            }
          )
          .catch(() => {});
      }
    }

    if (helpCount > 0 || stealCount > 0) {
      this.log(`[好友] 巡查完成: 帮扶 ${helpCount} 块地，偷菜 ${stealCount} 块地`);
    }
  }

  async acceptApplications() {
    const rep = await this.client.call(FRIEND_SVC, 'GetApplications', {});
    const apps = rep?.applications || [];
    const gids = apps.map((a) => Number(a.gid || 0)).filter((n) => n > 0);
    if (gids.length === 0) return;
    await this.guard.waitAction();
    await this.client.call(FRIEND_SVC, 'AcceptFriends', { friend_gids: gids });
    this.log(`[好友] 已自动同意 ${gids.length} 条好友申请`);
  }
}
