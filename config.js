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

  farm: {
    // 核心种收
    autoHarvest: true,
    autoClear: true,
    autoPlant: true,
    autoBuySeed: true,            // 背包没种子时自动从商店买种
    autoFertilize: true,
    autoCare: true,               // 浇水 + 新版合并除草除虫
    autoUnlockUpgradeLand: true,  // 自动解锁/升级土地

    // 仓库与日常福利
    autoSell: true,               // 自动出售背包果实（自动跳过牧草 7001 和锁定物品）
    autoOpenFertilizerPacks: true,// 自动开启化肥礼包/化肥道具
    autoTask: true,               // 自动领每日任务、成长任务、活跃度、图鉴奖励
    autoEmail: true,              // 每日自动一键领取邮箱奖励
    autoFreeGifts: true,          // 自动领商城免费礼包、QQ会员、月卡、每日分享
    autoBuyGoldBeanCollectionGift: true,  // 每周自动用金豆豆购买商城「金豆豆藏品礼包」(限购50，绝不花钻石/点券)
    autoOpenGoldBeanCollectionGift: true, // 自动开启背包中的「金豆豆藏品礼包」(101619)

    // 牧场 & 宠物
    autoRanch: true,              // 自动牧场（清理污物、收获、触发生产、补牧草、领牧场任务）
    ranchCheckMinutes: 5,         // 牧场常态兜底巡查间隔（分钟，对齐源站默认 5 分钟；有变更时 30 秒快复查）
    ranchFeedNormalStage: 'longest',      // 普通罐头喂养策略（对齐源站默认：'longest'=最长阶段, 'all'=全部, 'none'=不喂）
    ranchFeedOrganicStage: 'near_harvest',// 有机罐头喂养策略（对齐源站默认：'near_harvest'=成熟前10分钟冲刺, 'all'=全部, 'none'=不喂）
    autoRanchBreed: true,         // 牧场有空位时自动放养背包幼崽，不足时自动商店买幼崽补养
    autoRanchUpgrade: true,       // 牧场窝/棚/牧草机达到等级且牧场币(1007)足够时自动发起升级（绝不花点券/钻石）
    autoRanchLab: true,           // 动物培育所：26级自动解锁 + 优先用免费松果培育，免费次数用完后允许用点券(1002)培育闪耀幼崽（绝不花钻石 1004）
    autoRanchLabVoucher: true,    // 动物培育所允许使用点券(1002)进行培育（默认开启，遵循 ranchLabVoucherMinReserve 保底）
    ranchLabVoucherMinReserve: 0, // 动物培育所点券保留底线（0=用完即停）
    autoRanchPineConeToVoucher: true, // 牧场集市自动用松果(1008)兑换牧场金券(1007)
    autoRanchSell: true,          // 自动出售牧场产物
    autoPetCare: true,            // 自动宠物看护（领同气连枝礼包 + 自动喂狗粮）
    autoBuyDogFood: true,         // 背包没狗粮时自动用金币购买
    petTargetDays: 3,             // 宠物看护低于该天数时自动补狗粮
    autoPetTravel: true,          // 自动宠物旅行 + 川蜀纪行（领信/结算/战令/明信片/自动出游）
    travelFoodCount: 3,           // 宠物旅行单次投入食物份数（每份基础 4 小时，3 份约 12 小时，自动按食物上限封顶）
    travelGuardSwap: true,        // 出游时允许临时收回守护犬，出发后自动派另一只接替看护
    travelBuyFoodGold: true,      // 行囊食物库存不足时允许用金币自动补买（绝不花点券/钻石）
    travelAutoActivateCollection: true, // 川蜀文创藏品自动激活（仅 0→1 星，不升星）+ 自动领藏品评分奖励

    // QQ 餐厅（场景 3，全程绝不消耗点券/钻石）
    autoRestaurant: true,                     // 自动餐厅总开关
    restaurantCheckSeconds: 60,               // 餐厅巡查间隔（秒，支持 10~300 秒；优先于 restaurantCheckMinutes）
    restaurantCheckMinutes: 5,                // 兼容旧配置（仅当 restaurantCheckSeconds 未配置时生效）
    restaurantRestockThresholdPercent: 50,    // 菜品库存低于该百分比时自动一键补满
    restaurantAutoOrders: true,               // 自动下单、上菜、结账（含多轮复查）
    restaurantAutoRestock: true,              // 自动上架空槽位 + 自动补货
    restaurantAutoResearch: true,             // 自动研发新菜谱（仅用美食金币 1034）
    restaurantAutoStudy: true,                // 自动去好友餐厅偷师与结算召回（自动跳过非双向/拉黑好友）
    restaurantAutoStaffClaim: true,           // 自动领取兼职工资
    restaurantAutoHire: true,                 // 自动雇佣空闲员工（优先好友）
    restaurantAutoUseTakeout: true,           // 自动使用背包餐厅外卖道具
    restaurantEventClaim: true,               // 自动领开业大吉、爆单计划（仅免费档）、餐厅相聚奖励
    restaurantAutoTasks: true,                // 自动领餐厅成长/每日任务（支持 1.5/2 倍分享奖励）
    restaurantAutoDailyGift: true,            // 自动领餐厅商城每日免费礼包
    restaurantAutoShare: true,                // 自动上报餐厅每日分享并领每日分享奖励与商城分享礼包
    restaurantAutoBuild: true,                // 满足条件且美食金币足够时自动买/摆桌椅、扩建与升级家具
    restaurantAutoSkin: true,                 // 自动解锁（仅用美食金币 1034）并应用最高装扮分家具皮肤
    restaurantAutoBuyVoucherDecor: true,      // 允许用点券(1002)优先购买餐厅商城装扮/皮肤（绝不花钻石 1004，用完即停）
    restaurantVoucherMinReserve: 0,           // 餐厅点券保留底线（0=用完即停，可按需设保底如 500）
    restaurantAutoSocial: true,               // 自动清理自己/好友餐厅垃圾与社交道具、好友餐厅蹭饭

    // 好友互动（默认开启：按摘要过滤，单次操作约 1.6 秒拟人间隔；夜间由调度器按类隔离 2~5 分钟）
    autoAcceptFriends: true,      // 自动同意好友申请
    helpFriends: true,            // 帮好友浇水/除草/除虫
    stopHelpWhenExpLimit: true,   // 帮扶经验达今日上限后停止纯帮扶进门（跨日自动恢复）
    helpProtectDogIgnoreExpLimit: true, // 帮扶经验满后，仍继续帮已确认养护主犬的好友刷「同气连枝」礼包
    stealFriends: true,           // 偷好友成熟作物
    friendFarmMaxPerRound: 8,     // 好友农场单轮最多拜访人数（顺序轮转）
    stealFriendRanch: true,       // 偷好友牧场产物
    friendRanchMaxPerRound: 8,    // 好友牧场单轮最多拜访人数（顺序轮转）
    visitFriendRestaurant: true,  // 好友餐厅独立巡查（偷师、蹭饭、帮清垃圾）
    friendRestaurantCheckMinutes: 5, // 好友餐厅巡查间隔（分钟）
    friendRestaurantMaxPerRound: 8,  // 好友餐厅单轮最多蹭饭/帮清人数（顺序轮转）
    knownFriendGids: [],          // 可选：手动补充已知 QQ 好友 GID（也会自动从最近访客记录收录到 data/known-friends.json）

    defaultSeedId: 0,             // 0 = 自动选当前等级可买的最高级种子；填具体 ID 则固定种该种子
    bagSeedPriority: [],          // 可选：背包种子优先种植顺序（seedId 数组，排在前面的优先种）
    bagSeedLandTypes: {},         // 可选：指定某背包种子仅种在特定土地类型（如 { 20010: ['blue-crystal', 'purple-gold'] }）
    fertilizerLandTypes: ['blue-crystal', 'purple-gold', 'gold', 'black', 'red', 'normal'], // 允许施肥的土地类型白名单
    skipOwnSocialCleanup: false,  // 是否跳过清理自家农场互动道具（默认 false，照常清理）
    fertilizerMode: 'smart',      // 'smart'=对齐源站(种后普通肥+成熟前智能有机催熟收割), 'both'=普通+有机都施, 'normal'=仅普通(1011), 'organic'=仅有机(1012)
    fertilizerSmartSeconds: 300,  // smart 模式下，距离成熟 <= 该秒数时才循环施有机肥催熟（默认 300 秒 = 5 分钟）
    fertilizerId: 1011,           // 仅 fertilizerMode='normal' 时生效，1011=普通化肥, 1012=有机化肥
  },

  risk: {
    sleepStartHour: 1,         // 夜间低频时段开始（凌晨 1:00）
    sleepEndHour: 7,           // 夜间低频时段结束（早上 7:00）
    actionMinMs: 150,          // 同类操作内部间隔（对齐源站 100~300ms 连贯节奏）
    actionMaxMs: 300,
    categoryGapMinMs: 1500,    // 不同操作种类/模块之间的安全间隔（对齐源站 automation-lock 1500ms）
    categoryGapMaxMs: 2500,
    nightIntervalMinSec: 1200, // 夜间集中巡查最小间隔 20 分钟
    nightIntervalMaxSec: 1800, // 夜间集中巡查最大间隔 30 分钟
    wakeupMinDelaySec: 20,     // 成熟后最少等 20 秒再收
    wakeupMaxDelaySec: 180,    // 成熟后最多等 3 分钟再收
    maxConsecErrors: 3,        // 连续报错 3 次触发熔断
  },

  notifyWebhookUrl: process.env.NOTIFY_WEBHOOK || '',
};
