# dsh-pet-lan

DeepSeek Harness 插件：DSH 启动时拉起一个独立的 Electron 桌宠窗口，退出时关闭它；桌宠会说话、换表情、在你工作时有节制地看一眼屏幕并搭一句话。心跳随宿主一起运行，不注入提示词。

更新记录见 [CHANGELOG.md](CHANGELOG.md)。

## 组成

| 文件 | 作用 |
| --- | --- |
| `lib/index.js` | 宿主插件：启动桌宠、本地接口、识屏与自省 |
| `lib/heart.js` | 心跳：安静时段、间隔、每日额度与分账 |
| `cordis.patch.yml` | 注册插件 |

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

## 心跳与识屏

- 心跳每 4 分钟检查一次：安静时段、两次开口的最小间隔、离开多久算不在、每日额度、刚开过口都会影响是否开口。
- 识屏和心跳分账：识屏只记 `eyeCount`，不占心跳自己的每日额度；手动播报也不占。
- 每日额度在静默时段结束的那天重置（把时间往回拨 `quiet.end` 小时取日期），不按零点切日。
- 心跳目录优先取 `DSH_HEART_DIR`，否则取 `DSH_HOME/heart`；会话、语音等其余路径同样基于 `DSH_HOME`。Node 依次尝试 `DSH_HEART_NODE`、DSH 自带运行时与系统 Node。
- 桌宠的 `state.json` 与 `bridge.json` 都用临时文件加重命名写入，读到的是完整文件。

## 桌宠进程

桌宠应用目录默认是 DSH 的固定安装位置，可用 `DSH_PET_APP_DIR` 覆盖（测试或自检用）。Electron 依次尝试 `DSH_PET_ELECTRON_PATH`、DSH 的 Electron 目录与用户目录下的 Electron。没有可用 Electron 或应用目录时只记录日志，不影响宿主其余功能。`DSH_PET_NO_SPAWN=1` 可禁用自动启动，`DSH_PET_NO_AWARE=1` 可禁用自省循环。宿主卸载时会停止心跳与定时器，并结束桌宠进程。

## 安装

把本目录作为 DSH bundle 安装到 profile，重启 DSH 后生效。`cordis.patch.yml` 完成注册。
