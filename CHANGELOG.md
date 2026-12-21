# 更新记录

本文件记录 dsh-pet-lan 的版本变化（日期为 UTC+8）。

## 0.1.3 — 2026-12-21

### 改进

- 路径不再写死：桌宠应用目录默认跟随 `DSH_HOME`（未设置时为 `~/.dsh/pet-lan`），可用 `DSH_PET_APP_DIR` 覆盖；Electron 依次查找 `DSH_PET_ELECTRON_PATH` 与 `<DSH_HOME>/electron/electron.exe`。
- 心跳未设 `DSH_HOME` 时也回到 `~/.dsh/heart`；播报语音的 Node 依次尝试 `DSH_HEART_NODE`、当前运行时的 Node（非 Electron 时）、常见安装位置与 `PATH` 里的 `node.exe`。
- 识屏与自省提示词不再写死名字：默认是中性的「桌面伙伴 / 用户」，可用 `DSH_PET_USER_NAME`、`DSH_PET_NAME` 定制。
- README 增加架构图 `docs/architecture.png`（源文件 `docs/architecture.svg`）、环境变量表、调用示例与排障说明；明确本仓库只含宿主侧插件，桌宠 Electron 应用本体需自备，并写清接入约定。
- 包描述改为中性表述。

### 升级说明

- 如果你的桌宠应用不在 `<DSH_HOME>/pet-lan`，请设置 `DSH_PET_APP_DIR` 指向实际目录。
- 想要原本的拟人称呼，设置 `DSH_PET_NAME` 与 `DSH_PET_USER_NAME`；不设置就使用中性称呼。

### 验证

- `node --check lib/index.js`、`node --check lib/heart.js` 与宿主接口/心跳自检通过。

## 0.1.2 — 2026-12-21

### 安全

- 本地桌面接口统一要求请求头 `x-dsh-pet-token`：每次宿主启动生成随机令牌，写入桌宠目录下的 `bridge.json`；缺少或不匹配的请求返回 401，不会执行对应处理。
- 移除 `Access-Control-Allow-Origin: *`，跨域浏览器请求不再获得放行响应；响应增加 `Vary: Origin` 与 `Cache-Control: no-store`。
- 路由处理增加统一异常边界：内部错误只返回 500 JSON，不向宿主抛出。

### 新增与改进

- `/dsh-pet-7340/heart` 支持 `{ "patch": { ... } }` 修改心跳配置：只接受 `enabled`、`voice`、`gapMin`、`listenMin`、`awayMin`、`maxPerDay`、`quiet`，校验类型并限制取值范围；非法请求不写入。`{ "on": true/false }` 同样经过校验后安全保存。
- `{ "force": true, "text": "..." }` 的手动播报文本上限为 120 字。
- `state.json` 与 `bridge.json` 改为临时文件 + 重命名写入，避免桌宠或调用方读到半截文件。
- 心跳数据目录跟随 `DSH_HOME`（未设置时保持原默认位置）；Node 查找改用当前 DSH 自带运行时并保留标准安装路径。

### 升级说明

- 桌宠主进程、心跳脚本以及外部调用者需要从 `bridge.json` 读取 `token`，并在请求中携带 `x-dsh-pet-token`。旧的无令牌调用会收到 401。升级后请重启 DSH 让新插件生效。
- `bridge.json` 含本机访问令牌，请勿复制、分享或提交到版本库。

## 0.1.1 — 2026-12-07

### 新增

- 心跳（heartbeat）并入本插件：在 DSH 宿主内每 4 分钟检查一次，通过桌宠气泡和语音链路播报，不再需要独立心跳进程。

### 修复

- 识屏播报与心跳分账：识屏只记 `eyeCount`，不占心跳的每日额度；手动播报不占额度。
- 心跳与识屏共用 60 秒的「刚开过口」间隔，避免连续叠话。
- 每日额度改为从静默结束时刻重置，不再按零点切日；凌晨播报不会吃掉当天的全部额度。

## 0.1.0 — 2026-11-09

### 新增

- 首次公开发布：DSH 启动时拉起独立的 Electron 桌宠窗口，退出时关闭；支持环境变量与常见目录查找 Electron。
