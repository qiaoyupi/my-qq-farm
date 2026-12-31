# my-qq-farm

轻量级 QQ 农场全自动托管服务，基于 Node.js（ESM）、WebSocket、Protobuf 与 `tsdk.wasm` 构建，内置分模块自动化引擎、风控调度器、热更新 HTTP 服务与通知能力。

## 核心功能

- **农田自动化**（`src/engine/farmActions.js`）：自动收获、铲除枯萎、购买并种植（支持 `defaultSeedId` 自动选最高级种子与 `bagSeedPriority` 背包优先策略）、智能施肥（`smart` / `both` / `normal` / `organic` 模式，支持按土地类型白名单施肥）。
- **牧场与宠物**（`src/engine/ranchActions.js`、`petActions.js`、`travelActions.js`）：自动收蛋/喂养（普通与有机罐头分阶段策略）、动物培育、宠物看护自动补狗粮、宠物旅行自动投入食物。
- **QQ 餐厅自动化**（`src/engine/restaurantActions.js`）：自动巡查、低库存补货、低收益菜品自动替换、员工排班与工资领取、餐厅礼包/厨神券限额购买（全局硬拦截钻石 `1004` 消费）。
- **好友轮转巡查**（`src/engine/friendActions.js`、`friendList.js`）：按轮次上限（默认每轮 8 人）顺序巡查好友农场、牧场与餐厅，支持蹭饭/帮清与冷却控制。
- **日常与活动**（`src/engine/dailyActions.js`）：自动处理日常任务、签到、邮件、图鉴及活动奖励。
- **风控与调度**（`src/risk/guard.js`、`src/engine/scheduler.js`）：同类操作与跨模块安全间隔、成熟延迟唤醒、夜间低频时段（默认 `01:00–07:00` 降频）、连续报错熔断保护与优雅退出。
- **热更新与告警**（`src/server/hotReload.js`、`src/notify/notifier.js`）：提供本地 HTTP 热更新 `code` 接口、兼容 `QQFarmCodeHelper` 自动同步，支持 Webhook 告警推送。

## 目录结构

```text
.
├── config.js          # 运行策略、风控参数与热更新配置
├── index.js           # 主入口、定时上游检查与服务启动
├── proto/             # Protobuf 协议定义
├── wasm/              # tsdk.wasm 签名/加密模块
├── scripts/           # 启停、热更新与 proto 同步脚本
│   ├── start.sh       # 后台启动并写入 .bot.pid 与 logs/bot.log
│   ├── stop.sh        # 发送 SIGINT 优雅停止服务
│   ├── update-code.sh # 向热更新接口推送新抓到的 code
│   └── sync-proto.sh  # 从参考仓库同步 .proto 文件
└── src/
    ├── engine/        # 农场、牧场、餐厅、宠物、好友、日常与调度引擎
    ├── protocol/      # WebSocket 客户端与 tsdk 封装
    ├── risk/          # 频率限制与熔断风控
    ├── server/        # HTTP 热更新与 QQFarmCodeHelper 兼容服务
    ├── notify/        # Webhook 通知
    ├── env.js         # .env 加载
    └── logger.js      # 日志封装
```

## 环境要求

- Node.js `>= 18.0.0`（`package.json` 默认脚本使用 `22.21.1`）
- npm

## 快速开始

1. **安装依赖**

```bash
npm install
```

2. **配置环境变量**

```bash
cp .env.example .env
```

编辑 `.env`，至少填入 `FARM_CODE`（以及可选的 `HOT_RELOAD_TOKEN`、`NOTIFY_WEBHOOK`、`HELPER_*` 等）：

```env
FARM_CODE="你的登录code"
FARM_SERVER_URL="wss://gate-obt.nqf.qq.com/prod/ws"
HOT_RELOAD_HOST="127.0.0.1"
HOT_RELOAD_PORT="18080"
HOT_RELOAD_TOKEN=""
NOTIFY_WEBHOOK=""

# QQFarmCodeHelper 自动同步（留空密码即本地免密）
HELPER_ACCOUNT_NAME="QQ农场"
HELPER_USERNAME="admin"
HELPER_PASSWORD=""
```

3. **启动与停止**

- **前台运行**：

```bash
npm start
```

- **后台运行（推荐）**：

```bash
# 需已在 .env 中配置 FARM_CODE，也可直接传入参数
./scripts/start.sh
# 或: ./scripts/start.sh <你的code>

# 查看日志
tail -f logs/bot.log

# 优雅停止
./scripts/stop.sh
```

## 热更新 Code

服务运行期间若 `code` 过期，无需重启进程，可通过脚本热更新：

```bash
./scripts/update-code.sh <新抓到的code>
```

也可以配合 `QQFarmCodeHelper` 指向 `http://<HOT_RELOAD_HOST>:<HOT_RELOAD_PORT>` 实现自动同步 `code`。

## 策略与协议维护

- 种植、施肥、牧场、餐厅、好友轮转及风控参数均在 [config.js](config.js) 中集中配置。
- 如需同步参考仓库的 `.proto` 定义，可运行：

```bash
./scripts/sync-proto.sh
```
