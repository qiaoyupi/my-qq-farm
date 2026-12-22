import fs from 'node:fs';
import path from 'node:path';

let loaded = false;
const byFruitId = new Map();
const bySeedId = new Map();
const itemInfoMap = new Map();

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
          const seedId = Number(p?.seed_id || 0);
          const fruitId = Number(p?.fruit?.id || 0);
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
          const seedId = Number(entry?.seed_id || 0);
          const fruitId = Number(entry?.fruit_id || 0);
          const plant = {
            id: Number(entry?.id || 0),
            name: String(entry?.name || `植物#${entry?.id || fruitId || seedId}`),
            seed_id: seedId || null,
            fruit: { id: fruitId, count: Number(entry?.fruit_count || 0) },
          };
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
}

export function getPlantByFruitId(fruitId) {
  ensureLoaded();
  return byFruitId.get(Number(fruitId)) || null;
}

export function getPlantBySeedId(seedId) {
  ensureLoaded();
  return bySeedId.get(Number(seedId)) || null;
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
