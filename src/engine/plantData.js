import fs from 'node:fs';
import path from 'node:path';

let loaded = false;
const byFruitId = new Map();
const bySeedId = new Map();

function ensureLoaded() {
  if (loaded) return;
  loaded = true;
  const filePath = path.resolve(process.cwd(), 'data', 'Plant.json');
  if (!fs.existsSync(filePath)) return;
  try {
    const list = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (!Array.isArray(list)) return;
    for (const p of list) {
      const seedId = Number(p?.seed_id || 0);
      const fruitId = Number(p?.fruit?.id || 0);
      if (seedId > 0) bySeedId.set(seedId, p);
      if (fruitId > 0) byFruitId.set(fruitId, p);
    }
  } catch (e) {
    console.warn('[PlantData] 加载 data/Plant.json 失败:', e.message);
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

export function isFruitItemId(id) {
  ensureLoaded();
  return byFruitId.has(Number(id));
}

export function getFruitName(id) {
  const p = getPlantByFruitId(id);
  return p?.name ? String(p.name) : `果实#${id}`;
}

export function getSeedName(id) {
  const p = getPlantBySeedId(id);
  return p?.name ? String(p.name) : `种子#${id}`;
}
