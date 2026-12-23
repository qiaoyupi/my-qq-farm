import fs from 'node:fs';
import path from 'node:path';

let loaded = false;
const byPlantId = new Map();
const byFruitId = new Map();
const bySeedId = new Map();
const itemInfoMap = new Map();
const landConfigById = new Map();
const landConfigByCoord = new Map();

// 与源站 InvalidPlants.json 一致，过滤无效测试作物/种子
const INVALID_PLANT_IDS = new Set([2020002]);
const INVALID_SEED_IDS = new Set([29999]);

function parseGrowSeconds(growPhases) {
  if (!growPhases || typeof growPhases !== 'string') return 0;
  let total = 0;
  for (const part of growPhases.split(';')) {
    const seg = part.trim();
    if (!seg) continue;
    const idx = seg.lastIndexOf(':');
    if (idx < 0) continue;
    const sec = Number(seg.slice(idx + 1));
    if (Number.isFinite(sec) && sec > 0) total += sec;
  }
  return total;
}

function ensureLoaded() {
  if (loaded) return;
  loaded = true;

  // 1. 加载主植物表 Plant.json
  const plantPath = path.resolve(process.cwd(), 'data', 'Plant.json');
  if (fs.existsSync(plantPath)) {
    try {
      const list = JSON.parse(fs.readFileSync(plantPath, 'utf-8'));
      if (Array.isArray(list)) {
        for (const p of list) {
          const id = Number(p?.id || 0);
          const seedId = Number(p?.seed_id || 0);
          const fruitId = Number(p?.fruit?.id || 0);
          if (id > 0) byPlantId.set(id, p);
          if (seedId > 0) bySeedId.set(seedId, p);
          if (fruitId > 0) byFruitId.set(fruitId, p);
        }
      }
    } catch (e) {
      console.warn('[PlantData] 加载 data/Plant.json 失败:', e.message);
    }
  }

  // 2. 合并活动作物增量表 EventPlants.json（补齐尚未进入全量表的活动作物/果实）
  const eventPlantPath = path.resolve(process.cwd(), 'data', 'EventPlants.json');
  if (fs.existsSync(eventPlantPath)) {
    try {
      const list = JSON.parse(fs.readFileSync(eventPlantPath, 'utf-8'));
      if (Array.isArray(list)) {
        for (const entry of list) {
          const id = Number(entry?.id || 0);
          const seedId = Number(entry?.seed_id || 0);
          const fruitId = Number(entry?.fruit_id || 0);
          const plant = {
            id,
            name: String(entry?.name || `植物#${entry?.id || fruitId || seedId}`),
            seed_id: seedId || null,
            fruit: { id: fruitId, count: Number(entry?.fruit_count || 0) },
            seasons: Number(entry?.seasons || 1),
            size: Number(entry?.size || 1),
            exp: Number(entry?.exp || 0),
          };
          if (id > 0 && !byPlantId.has(id)) byPlantId.set(id, plant);
          if (seedId > 0 && !bySeedId.has(seedId)) bySeedId.set(seedId, plant);
          if (fruitId > 0 && !byFruitId.has(fruitId)) byFruitId.set(fruitId, plant);
        }
      }
    } catch (e) {
      console.warn('[PlantData] 加载 data/EventPlants.json 失败:', e.message);
    }
  }

  // 3. 加载全量物品表 MCItemInfo.json（与源站 ItemInfo.json 同源，覆盖 type=6 普通果实 / type=17 变异果实）
  const itemInfoPath = path.resolve(process.cwd(), 'data', 'MCItemInfo.json');
  if (fs.existsSync(itemInfoPath)) {
    try {
      const list = JSON.parse(fs.readFileSync(itemInfoPath, 'utf-8'));
      if (Array.isArray(list)) {
        for (const row of list) {
          const id = Number(row?.id || 0);
          if (id <= 0) continue;
          itemInfoMap.set(id, {
            id,
            type: Number(row?.type || 0),
            name: row?.name ? String(row.name) : '',
            sells: row?.sells ? String(row.sells) : '',
            sell_cond: row?.sell_cond ? String(row.sell_cond).trim() : '',
            cond_sells: row?.cond_sells ? String(row.cond_sells) : '',
          });
        }
      }
    } catch (e) {
      console.warn('[PlantData] 加载 data/MCItemInfo.json 失败:', e.message);
    }
  }

  // 4. 加载土地坐标表 Land.json（支持 2x2 等多格作物布局计算）
  const landPath = path.resolve(process.cwd(), 'data', 'Land.json');
  if (fs.existsSync(landPath)) {
    try {
      const list = JSON.parse(fs.readFileSync(landPath, 'utf-8'));
      if (Array.isArray(list)) {
        for (const row of list) {
          const id = Number(row?.id || 0);
          if (id <= 0) continue;
          const x = Number(row.grid_x);
          const y = Number(row.grid_y);
          const entry = { id, grid_x: x, grid_y: y };
          landConfigById.set(id, entry);
          if (Number.isFinite(x) && Number.isFinite(y)) {
            landConfigByCoord.set(`${x},${y}`, entry);
          }
        }
      }
    } catch (e) {
      console.warn('[PlantData] 加载 data/Land.json 失败:', e.message);
    }
  }
}

export function isInvalidSeedId(seedId) {
  ensureLoaded();
  const id = Number(seedId || 0);
  if (INVALID_SEED_IDS.has(id)) return true;
  const p = bySeedId.get(id);
  return Boolean(p && INVALID_PLANT_IDS.has(Number(p.id || 0)));
}

export function getPlantById(plantId) {
  ensureLoaded();
  return byPlantId.get(Number(plantId)) || null;
}

export function getPlantByFruitId(fruitId) {
  ensureLoaded();
  return byFruitId.get(Number(fruitId)) || null;
}

export function getPlantBySeedId(seedId) {
  ensureLoaded();
  return bySeedId.get(Number(seedId)) || null;
}

export function getPlantGrowSeconds(plant) {
  if (!plant) return 0;
  return parseGrowSeconds(plant.grow_phases);
}

export function getPlantExpPerHour(seedId) {
  ensureLoaded();
  const p = bySeedId.get(Number(seedId));
  if (!p) return 0;
  const exp = Number(p.exp || 0);
  const growSec = parseGrowSeconds(p.grow_phases);
  if (exp <= 0 || growSec <= 0) return 0;
  return (exp * 3600) / growSec;
}

export function getItemInfo(itemId) {
  ensureLoaded();
  return itemInfoMap.get(Number(itemId)) || null;
}

export function isFruitItemId(id) {
  ensureLoaded();
  const numId = Number(id);
  if (byFruitId.has(numId)) return true;
  const info = itemInfoMap.get(numId);
  return info ? info.type === 6 || info.type === 17 : false;
}

export function getFruitName(id) {
  ensureLoaded();
  const numId = Number(id);
  const p = byFruitId.get(numId);
  if (p?.name) return String(p.name);
  const info = itemInfoMap.get(numId);
  if (info?.name) return info.name;
  return `果实#${id}`;
}

export function getSeedName(id) {
  ensureLoaded();
  const numId = Number(id);
  const p = bySeedId.get(numId);
  if (p?.name) return String(p.name);
  const info = itemInfoMap.get(numId);
  if (info?.name) return info.name;
  return `种子#${id}`;
}

export function getLandConfigById(landId) {
  ensureLoaded();
  return landConfigById.get(Number(landId)) || null;
}

export function getLandConfigByCoordinate(x, y) {
  ensureLoaded();
  return landConfigByCoord.get(`${Number(x)},${Number(y)}`) || null;
}

// 对齐源站 land-analysis.ts buildPlantingLayouts：为 size x size 作物枚举所有完整空地布局
export function buildPlantingLayouts(availableLandIds, plantSize = 1) {
  ensureLoaded();
  const size = Math.max(1, Number(plantSize || 1));
  const orderedIds = [...new Set((availableLandIds || []).map(Number).filter((n) => n > 0))];
  if (size === 1) {
    return orderedIds.map((id) => ({ anchorLandId: id, landIds: [id] }));
  }
  const available = new Set(orderedIds);
  const layouts = [];
  const seen = new Set();
  for (const anchorLandId of orderedIds) {
    const anchor = landConfigById.get(anchorLandId);
    if (!anchor) continue;
    const footprint = [];
    let complete = true;
    for (let yOff = 0; yOff < size && complete; yOff++) {
      for (let xOff = 0; xOff < size; xOff++) {
        const land = landConfigByCoord.get(`${anchor.grid_x + xOff},${anchor.grid_y + yOff}`);
        const id = Number(land?.id || 0);
        if (!id || !available.has(id)) {
          complete = false;
          break;
        }
        footprint.push(id);
      }
    }
    if (!complete) continue;
    const key = [...footprint].sort((a, b) => a - b).join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    layouts.push({ anchorLandId, landIds: footprint });
  }
  return layouts;
}

// 对齐源站 land-analysis.ts selectNonOverlappingLayouts：选出最多 maxCount 组互不重叠布局
export function selectNonOverlappingLayouts(layouts, maxCount) {
  const source = Array.isArray(layouts) ? layouts : [];
  const limit = Math.max(0, Number(maxCount || 0));
  if (limit === 0 || source.length === 0) return [];

  let best = [];
  function visit(index, selected, occupied) {
    if (selected.length > best.length) best = [...selected];
    if (selected.length >= limit || index >= source.length) return;
    if (selected.length + source.length - index <= best.length) return;

    const layout = source[index];
    if (layout.landIds.every((id) => !occupied.has(id))) {
      const nextOccupied = new Set(occupied);
      layout.landIds.forEach((id) => nextOccupied.add(id));
      selected.push(layout);
      visit(index + 1, selected, nextOccupied);
      selected.pop();
    }
    visit(index + 1, selected, occupied);
  }
  visit(0, [], new Set());
  return best.slice(0, limit);
}
