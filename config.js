import { loadEnvFile } from './src/env.js';

loadEnvFile();

export const CONFIG = {
  serverUrl: process.env.FARM_SERVER_URL || 'wss://gate-obt.nqf.qq.com/prod/ws',
  os: 'Windows',
  platform: 'qq',
  clientVersion: '1.19.0.8_20261228',
  heartbeatIntervalMs: 25000,

  hotReloadHost: process.env.HOT_RELOAD_HOST || '127.0.0.1',
  hotReloadPort: Number(process.env.HOT_RELOAD_PORT || 18080),
  hotReloadToken: process.env.HOT_RELOAD_TOKEN || '',

  // QQFarmCodeHelper 兼容同步配置（单账号实例默认开箱即用）
  codeHelper: {
    accountId: process.env.HELPER_ACCOUNT_ID || 'default',
    accountName: process.env.HELPER_ACCOUNT_NAME || 'QQ农场',
    uin: process.env.HELPER_UIN || process.env.HELPER_QQ || '',
    username: process.env.HELPER_USERNAME || 'admin',
    password: process.env.HELPER_PASSWORD || '',
  },

  // 所有常规自动化功能默认全开，全局硬拦截钻石 (1004) 消费；此处仅保留可调策略参数
  farm: {
    // 农田种植与施肥策略
    defaultSeedId: 0,             // 0 = 自动选当前等级可买的最高级种子；填具体 ID 则固定种该种子
    bagSeedPriority: [],          // 可选：背包种子优先种植顺序（seedId 数组，排在前面的优先种）
    bagSeedLandTypes: {},         // 可选：指定某背包种子仅种在特定土地类型（如 { 20010: ['blue-crystal', 'purple-gold'] }）
    fertilizerLandTypes: ['blue-crystal', 'purple-gold', 'gold', 'black', 'red', 'normal'], // 允许施肥的土地类型白名单
    fertilizerMode: 'smart',      // 'smart'=种后普通肥+成熟前智能有机催熟收割, 'both'=普通+有机都施, 'normal'=仅普通(1011), 'organic'=仅有机(1012)
    fertilizerSmartSeconds: 300,  // smart 模式下，距离成熟 <= 该秒数时循环施有机肥催熟（默认 300 秒 = 5 分钟）
    fertilizerId: 1011,           // 仅 fertilizerMode='normal' 时生效，1011=普通化肥, 1012=有机化肥

    // 牧场与宠物参数
    ranchCheckMinutes: 5,         // 牧场常态兜底巡查间隔（分钟，有变更时 30 秒快复查）
    ranchFeedNormalStage: 'longest',      // 普通罐头喂养策略：'longest'=最长阶段, 'all'=全部, 'none'=不喂
    ranchFeedOrganicStage: 'near_harvest',// 有机罐头喂养策略：'near_harvest'=成熟前10分钟冲刺, 'all'=全部, 'none'=不喂
    ranchLabVoucherMinReserve: 0, // 动物培育所点券 (1002) 保留底线（0=用完即停）
    petTargetDays: 3,             // 宠物看护低于该天数时自动补狗粮
    travelFoodCount: 3,           // 宠物旅行单次投入食物份数（自动按食物上限封顶）

    // QQ 餐厅参数（允许美食金币 1034、厨神券 1036 与保底内点券 1002，绝不花钻石 1004）
    restaurantCheckSeconds: 60,               // 餐厅巡查间隔（秒，支持 10~300 秒）
    restaurantRestockThresholdPercent: 50,    // 菜品库存低于该百分比时自动补满
    restaurantVoucherMinReserve: 0,           // 餐厅点券 (1002) 保留底线（0=用完即停）
    restaurantChefVoucherTakeoutDailyLimit: 1,// 厨神券每日购买礼包商店小份外卖笔数上限（对齐源站默认 1 笔，0=不买，上限 20）
    friendRestaurantCheckMinutes: 5,          // 好友餐厅巡查间隔（分钟）

    // 好友巡查参数
    friendFarmMaxPerRound: 8,         // 好友农场单轮最多拜访人数（顺序轮转）
    friendRanchMaxPerRound: 8,        // 好友牧场单轮最多拜访人数（顺序轮转）
    friendRestaurantMaxPerRound: 8,   // 好友餐厅单轮最多蹭饭/帮清人数（顺序轮转）
    knownFriendGids: [],              // 可选：手动补充已知 QQ 好友 GID
  },

  risk: {
    sleepStartHour: 1,         // 夜间低频时段开始（凌晨 1:00）
    sleepEndHour: 7,           // 夜间低频时段结束（早上 7:00）
    actionMinMs: 150,          // 同类操作内部间隔
    actionMaxMs: 300,
    categoryGapMinMs: 1500,    // 不同操作种类/模块之间的安全间隔
    categoryGapMaxMs: 2500,
    nightIntervalMinSec: 1200, // 夜间集中巡查最小间隔 20 分钟
    nightIntervalMaxSec: 1800, // 夜间集中巡查最大间隔 30 分钟
    wakeupMinDelaySec: 20,     // 成熟后最少等 20 秒再收
    wakeupMaxDelaySec: 180,    // 成熟后最多等 3 分钟再收
    maxConsecErrors: 3,        // 连续报错 3 次触发熔断
  },

  notifyWebhookUrl: process.env.NOTIFY_WEBHOOK || '',
};
