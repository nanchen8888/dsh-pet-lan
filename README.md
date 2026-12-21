# dsh-pet-lan

![dsh-pet-lan 架构图：Electron 桌宠窗口、本地 HTTP 桥与心跳循环](docs/architecture.png)

给 DeepSeek Harness 的**桌宠宿主插件**（Windows）：DSH 启动时拉起独立的 Electron 桌宠窗口，退出时关闭；桌宠会说话、换表情，在你工作时有节制地看一眼屏幕并搭一句话。心跳随宿主一起运行。

> **本仓库只包含宿主侧插件。** 桌宠窗口本体（Electron 应用的 `main.js`、`index.html`、表情与素材等）不在本仓库里，需要你自备或自行实现一个应用目录。插件负责拉起它、写入气泡状态，并提供本地接口与心跳调度。

更新记录见 [CHANGELOG.md](CHANGELOG.md)。

## 组成

| 文件 | 作用 |
| --- | --- |
| `lib/index.js` | 宿主插件：启动桌宠、本地 HTTP 接口、识屏与自省 |
| `lib/heart.js` | 心跳：安静时段、间隔、每日额度与分账 |
| `docs/architecture.png` | 架构图（`docs/architecture.svg` 为可编辑源文件） |
| `cordis.patch.yml` | 注册插件 |

## 安装

1. 准备一个 Electron 可执行文件（DSH 自带的 Electron 通常已经够用）。
2. 准备桌宠应用目录，默认放在 `<DSH_HOME>/pet-lan`（见下文「桌宠进程与桌宠本体」）。
3. 在 DSH 的插件管理中把本目录（或打包后的 tgz）安装为 bundle，重启 DSH。`cordis.patch.yml` 完成注册。

需要 Node.js 22 及以上的 DSH 桌面端；识屏与自省调用 PowerShell，目前面向 Windows。

## 配置（环境变量）

在启动 DSH 的环境中设置，均可省略：

| 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `DSH_HOME` | `~/.dsh` | DSH 数据根目录；`heart/`、默认桌宠目录都基于它 |
| `DSH_PET_APP_DIR` | `<DSH_HOME>/pet-lan` | 桌宠应用目录 |
| `DSH_PET_ELECTRON_PATH` | `<DSH_HOME>/electron/electron.exe` | Electron 可执行文件 |
| `DSH_HEART_DIR` | `<DSH_HOME>/heart` | 心跳账本与配置目录 |
| `DSH_HEART_NODE` | 自动查找 | 播报语音时使用的 `node` |
| `DSH_PET_USER_NAME` | `用户` | 识屏 / 自省提示词里对使用者的称呼 |
| `DSH_PET_NAME` | 空 | 识屏 / 自省提示词里桌宠的名字；空着就是中性的「桌面伙伴」 |
| `DSH_PET_NO_SPAWN=1` | 否 | 不自动拉起桌宠（只提供接口） |
| `DSH_PET_NO_AWARE=1` | 否 | 关闭自省循环（仍可手动识屏） |

## 本地接口

宿主在本机启动一个接口，所有 `/dsh-pet-7340/*` 路由都需要请求头 `x-dsh-pet-token`；缺少或不匹配时直接返回 `401`，不读请求体、不截屏、不说话。令牌在每次宿主启动时随机生成，连同地址写入桌宠目录的 `bridge.json`（`origin`、`token`、`at`）。这个文件是本机凭据，请勿外传或提交进版本库。

| 路径（前缀 `/dsh-pet-7340`） | 方法 | 说明 |
| --- | --- | --- |
| `/broadcast`、`/say` | GET / POST | 让桌宠说一句话。JSON 里用 `text`（或 `say`、`message`）给出文本，`secs` 可控制显示秒数。 |
| `/heart` | GET / POST | 查看或修改心跳。`{ "on": true\|false }` 开关；`{ "patch": { ... } }` 保存设置；`{ "force": true, "text": "..." }` 立刻说一句（最多 120 字，不占每日额度）。 |
| `/look`、`/eye` | GET / POST | 识屏并让桌宠说一句。`hint` 最多 200 字；`mode: "tell"` 时只返回文字、不播放；`maxWidth`、`secs` 可选。 |
| `/aware` | GET / POST | 查看或开关自省：`{ "on": true\|false }`。 |
| `/status` | GET | 桌宠是否在运行、当前气泡与状态、上次识屏和自省情况。 |
| `/reload` | 任意 | 仅为兼容旧调用保留；桌宠是轮询状态文件的，返回 `reloaded: false`。 |

心跳的 `patch` 只接受这些字段，其他字段会整包被拒绝、原设置不变：

```json
{
  "enabled": true,
  "voice": true,
  "gapMin": 90,
  "listenMin": 20,
  "awayMin": 240,
  "maxPerDay": 3,
  "quiet": { "start": 23, "end": 9 }
}
```

`gapMin`、`listenMin`、`awayMin` 为 1–1440 分钟，`maxPerDay` 为 0–24，`quiet.start` / `quiet.end` 为 0–23 的整点；数字超出范围会被夹到边界。`enabled` / `voice` 必须是布尔值。`quiet.start === quiet.end` 视为全天静默。

### 调用示例（PowerShell）

```powershell
$bridge = Get-Content "$env:USERPROFILE\.dsh\pet-lan\bridge.json" -Raw | ConvertFrom-Json
Invoke-RestMethod "$($bridge.origin)/dsh-pet-7340/say" -Method Post `
  -Headers @{ 'x-dsh-pet-token' = $bridge.token } `
  -ContentType 'application/json' `
  -Body (@{ text = '喝口水吧。'; secs = 6 } | ConvertTo-Json)
```

如果你的 `pet-lan` 不在默认目录，把示例里的路径换成你自己的桌宠目录即可。

## 心跳与识屏

- 心跳每 4 分钟检查一次：安静时段、两次开口的最小间隔、离开多久算不在、每日额度、刚开过口都会影响是否开口。
- 识屏和心跳分账：识屏只记 `eyeCount`，不占心跳自己的每日额度；手动播报也不占。
- 每日额度在静默时段结束的那天重置（把时间往回拨 `quiet.end` 小时取日期），不按零点切日。
- 心跳目录优先取 `DSH_HEART_DIR`，否则取 `<DSH_HOME>/heart`；会话、语音等其余路径同样基于 `DSH_HOME`。Node 优先用 `DSH_HEART_NODE`，否则用当前运行时自带的 Node，或从常见安装位置与 `PATH` 中查找 `node`。
- `voice: true` 时会调用 `<DSH_HOME>/tts/say-line.mjs` 播报语音。这个语音脚本不属于本插件；没有它时只会没有语音，不影响气泡、心跳状态与接口。
- 桌宠的 `state.json` 与 `bridge.json` 都用临时文件加重命名写入，读到的是完整文件。

## 桌宠进程与桌宠本体

桌宠应用目录默认是 `<DSH_HOME>/pet-lan`（`DSH_HOME` 未设置时是 `~/.dsh/pet-lan`），可用 `DSH_PET_APP_DIR` 覆盖。Electron 依次尝试 `DSH_PET_ELECTRON_PATH` 与 `<DSH_HOME>/electron/electron.exe`。没有可用的 Electron 或应用目录时只记录日志，不影响宿主其余功能。`DSH_PET_NO_SPAWN=1` 可禁用自动启动，`DSH_PET_NO_AWARE=1` 可禁用自省循环。宿主卸载时会停止心跳与定时器，并结束桌宠进程。

**桌宠本体需要你自备。** 只要满足下面几点，任意 Electron 窗口都能接到本插件：

- 目录里有自己的 `package.json` 与入口，双击 `electron.exe <你的应用目录>` 能打开窗口。
- 按你的节奏轮询同目录的 `state.json`（常见实现约 800ms 一次），把其中的气泡状态画出来；插件写入气泡时会更新 `say`、`sayAt` 等字段。
- 需要调用本地接口时，先从同目录的 `bridge.json` 读取 `origin` 与 `token`，并在请求里带上 `x-dsh-pet-token`。

## 自检

```powershell
node --check lib/index.js
node --check lib/heart.js
```
