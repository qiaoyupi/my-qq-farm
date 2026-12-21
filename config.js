import { loadEnvFile } from './src/env.js';

loadEnvFile();

export const CONFIG = {
  serverUrl: process.env.FARM_SERVER_URL || 'wss://gate-obt.nqf.qq.com/prod/ws',
  os: 'Android',
  platform: 'qq',
  clientVersion: '1.18.2.25_20261218',
  heartbeatIntervalMs: 25000,

  hotReloadHost: process.env.HOT_RELOAD_HOST || '127.0.0.1',
  hotReloadPort: Number(process.env.HOT_RELOAD_PORT || 18080),
  hotReloadToken: process.env.HOT_RELOAD_TOKEN || '',

  farm: {
    // 核心种收
    autoHarvest: true,
    autoClear: true,
    autoPlant: true,
    autoBuySeed: true,            // 背包没种子时自动从商店买种
    autoFertilize: true,
    autoCare: true,               // 浇水 + 新版合并除草除虫
    autoUnlockUpgradeLand: false, // 自动解锁/升级土地（默认关闭，防花光金币）

    // 仓库与日常福利
    autoSell: true,               // 自动出售背包果实（自动跳过牧草 7001 和锁定物品）
    autoOpenFertilizerPacks: true,// 自动开启化肥礼包/化肥道具
    autoTask: true,               // 自动领每日任务、成长任务、活跃度、图鉴奖励
    autoEmail: true,              // 每日自动一键领取邮箱奖励
    autoFreeGifts: true,          // 自动领商城免费礼包、QQ会员、月卡、每日分享

    // 牧场 & 宠物
    autoRanch: true,              // 自动牧场（清理污物、收获、触发生产、补牧草、领牧场任务）
    autoRanchSell: true,          // 自动出售牧场产物
    autoPetCare: true,            // 自动宠物看护（领同气连枝礼包 + 自动喂狗粮）
    autoBuyDogFood: false,        // 背包没狗粮时自动用金币购买（默认关闭）
    petTargetDays: 3,             // 宠物看护低于该天数时自动补狗粮

    // 好友互动（默认关闭保安全，可在控制台面板随时开启）
    autoAcceptFriends: false,     // 自动同意好友申请
    helpFriends: false,           // 帮好友浇水/除草/除虫
    stealFriends: false,          // 偷好友成熟作物

    defaultSeedId: 0,             // 0 = 自动选当前等级可买的最高级种子；填具体 ID 则固定种该种子
    fertilizerId: 1011,           // 1011=普通化肥, 1012=有机化肥
  },

  risk: {
    sleepStartHour: 1,       // 凌晨 1:00 进入夜间休眠（保持心跳不断连，停止操作）
    sleepEndHour: 7,         // 早上 7:00~7:45 随机唤醒
    actionMeanMs: 1600,      // 单次操作均值延迟 1.6 秒
    actionStdDevMs: 450,     // 标准差 450ms（正态分布）
    actionMinMs: 800,        // 物理最低间隔 800ms
    wakeupMinDelaySec: 20,   // 成熟后最少等 20 秒再收
    wakeupMaxDelaySec: 180,  // 成熟后最多等 3 分钟再收
    maxConsecErrors: 3,      // 连续报错 3 次触发熔断
  },

  notifyWebhookUrl: process.env.NOTIFY_WEBHOOK || '',
};
