import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../../config.js';

const FRIEND_SVC = 'gamepb.friendpb.FriendService';
const INTERACT_CANDIDATES = [
  ['gamepb.interactpb.InteractService', 'InteractRecords'],
  ['gamepb.interactpb.InteractService', 'GetInteractRecords'],
  ['gamepb.interactpb.VisitorService', 'InteractRecords'],
  ['gamepb.interactpb.VisitorService', 'GetInteractRecords'],
];
const BATCH_SIZE = 35;
const VISITOR_SYNC_INTERVAL_MS = 10 * 60 * 1000;
const STORE_PATH = path.resolve(process.cwd(), 'data', 'known-friends.json');

let preferredInteractRpc = null;
let lastVisitorSyncAt = 0;

function normalizeGids(values, selfGid = 0) {
  const out = [];
  const seen = new Set();
  for (const v of Array.isArray(values) ? values : []) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0 || n === selfGid || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

function loadStoredGids() {
  try {
    if (!fs.existsSync(STORE_PATH)) return [];
    const raw = JSON.parse(fs.readFileSync(STORE_PATH, 'utf-8'));
    return normalizeGids(Array.isArray(raw) ? raw : raw?.gids || []);
  } catch {
    return [];
  }
}

function saveStoredGids(gids) {
  try {
    fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
    fs.writeFileSync(STORE_PATH, JSON.stringify({ gids }, null, 2), 'utf-8');
  } catch {
    // 忽略持久化失败
  }
}

function getAllKnownGids(selfGid = 0) {
  const fromConfig = Array.isArray(CONFIG.farm.knownFriendGids) ? CONFIG.farm.knownFriendGids : [];
  const fromDisk = loadStoredGids();
  return normalizeGids([...fromConfig, ...fromDisk], selfGid);
}

export function recordKnownFriendGids(newGids, selfGid = 0, logFn = null, source = '') {
  return mergeAndPersistGids(newGids, selfGid, logFn, source);
}

function mergeAndPersistGids(newGids, selfGid = 0, logFn = null, source = '') {
  const before = getAllKnownGids(selfGid);
  const merged = normalizeGids([...before, ...newGids], selfGid);
  if (merged.length > before.length) {
    saveStoredGids(merged);
    if (logFn) {
      logFn(`[好友] 已从${source || '互动记录'}自动补充 ${merged.length - before.length} 位好友 GID（累计 ${merged.length} 位）`);
    }
  }
  return merged;
}

async function syncGidsFromVisitors(client, logFn) {
  const now = Date.now();
  if (lastVisitorSyncAt > 0 && now - lastVisitorSyncAt < VISITOR_SYNC_INTERVAL_MS) return;
  lastVisitorSyncAt = now;

  const list = preferredInteractRpc
    ? [preferredInteractRpc, ...INTERACT_CANDIDATES.filter((c) => c !== preferredInteractRpc)]
    : INTERACT_CANDIDATES;

  for (const cand of list) {
    const [svc, method] = cand;
    try {
      const rep = await client.call(svc, method, {}, 4000, {
        reqType: 'gamepb.interactpb.InteractRecordsRequest',
        respType: 'gamepb.interactpb.InteractRecordsReply',
      });
      preferredInteractRpc = cand;
      const gids = (rep?.records || []).map((r) => Number(r?.visitor_gid || 0));
      mergeAndPersistGids(gids, Number(client.gid || 0), logFn, '最近访客');
      return;
    } catch {
      // 尝试下一个候选服务名
    }
  }
}

function dedupeFriends(friends, selfGid = 0) {
  const out = [];
  const seen = new Set();
  for (const f of Array.isArray(friends) ? friends : []) {
    const gid = Number(f?.gid || 0);
    if (gid <= 0 || gid === selfGid || seen.has(gid)) continue;
    seen.add(gid);
    out.push(f);
  }
  return out;
}

/**
 * 获取好友列表（兼容 QQ 新版 GetGameFriends + SyncAll + 最近访客自动发现，以及微信 GetAll）
 * @param {import('../protocol/client.js').FarmClient} client
 * @param {1 | 2 | 3} sceneId 1=农场 2=牧场 3=餐厅
 * @param {(msg: string, level?: string) => void} logFn
 */
export async function fetchFriends(client, sceneId = 1, logFn = () => {}) {
  const selfGid = Number(client.gid || 0);

  if (CONFIG.platform !== 'qq') {
    const rep = await client.call(FRIEND_SVC, 'GetAll', { global_scene_id: sceneId });
    const blocked = new Set();
    for (const row of rep?.blocked_players || []) {
      const g = Number(row?.gid || 0);
      if (g > 0) blocked.add(g);
    }
    for (const row of rep?.blocked_by_players || []) {
      const g = Number(row?.gid || 0);
      if (g > 0) blocked.add(g);
    }
    const raw = (rep?.game_friends || rep?.friends || []).filter((f) => !blocked.has(Number(f?.gid || 0)));
    return dedupeFriends(raw, selfGid);
  }

  // QQ 端：
  // 1) 从最近访客记录自动收集好友 GID 并持久化到 data/known-friends.json
  await syncGidsFromVisitors(client, logFn);

  // 2) 用已知 GID 分批调用 GetGameFriends（QQ 新版主接口）
  const knownGids = getAllKnownGids(selfGid);
  if (knownGids.length > 0) {
    const all = [];
    for (let i = 0; i < knownGids.length; i += BATCH_SIZE) {
      const batch = knownGids.slice(i, i + BATCH_SIZE);
      try {
        const rep = await client.call(FRIEND_SVC, 'GetGameFriends', {
          gids: batch,
          global_scene_id: sceneId,
        });
        all.push(...(rep?.game_friends || []));
      } catch (e) {
        logFn(`[好友] GetGameFriends 批次请求失败: ${e.message}`, 'WARN');
      }
      if (i + BATCH_SIZE < knownGids.length) {
        await new Promise((r) => setTimeout(r, 600));
      }
    }
    const deduped = dedupeFriends(all, selfGid);
    if (deduped.length > 0) return deduped;
  }

  // 3) 兜底尝试 SyncAll（部分版本可用）
  try {
    const rep = await client.call(FRIEND_SVC, 'SyncAll', {
      open_ids: [],
      global_scene_id: sceneId,
    });
    const list = dedupeFriends(rep?.game_friends || [], selfGid);
    if (list.length > 0) {
      mergeAndPersistGids(list.map((f) => f.gid), selfGid, logFn, 'SyncAll');
      return list;
    }
  } catch {
    // SyncAll 不可用则静默降级
  }

  if (knownGids.length === 0) {
    logFn(
      '[好友] QQ 端已切换为 GetGameFriends，目前访客记录和配置中均无已知好友 GID；等有好友来访后会自动收录，或在 config.js 的 knownFriendGids 中手动填入好友 GID',
      'WARN'
    );
  }
  return [];
}
