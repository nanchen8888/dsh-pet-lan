import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHeart, saveConfig } from "./heart.js";

export const name = "pet-lan";
export const inject = ["webServer", "llm", "attachments", "agentDefaultModel"];

// 桌宠应用默认放在 DSH 数据目录下，可用 DSH_PET_APP_DIR 覆盖
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const APP_DIR = process.env.DSH_PET_APP_DIR || path.join(DSH_HOME, "pet-lan");
const STATE = path.join(APP_DIR, "state.json");
const BRIDGE = path.join(APP_DIR, "bridge.json");
const EYE_DIR = path.join(APP_DIR, "eye");
const SHOT = path.join(EYE_DIR, "shot.jpg");
const CAPTURE_PS = path.join(EYE_DIR, "capture.ps1");
const AWARE_PS = path.join(EYE_DIR, "aware.ps1");
const SAY_SECS = 18;
const SAY_MAX = 60;

// 自省节奏（毫秒）：只在「他换事了」或「同一件事隔太久」时真的去看一眼
const AWARE_TICK_MS = 3 * 60 * 1000;      // 3 分钟探一次前台窗口（这一步不花钱）
const AWARE_MIN_GAP_MS = 6 * 60 * 1000;   // 两次真实看图至少隔 6 分钟
const AWARE_SAME_GAP_MS = 40 * 60 * 1000; // 一直干同一件事时，40 分钟才再看
const AWARE_IDLE_SKIP_MS = 12 * 60 * 1000; // 人离开 12 分钟就不瞎看
const AWARE_SAY_GAP_MS = 8 * 60 * 1000;   // 上句话还在 8 分钟内，别连嘴

// 可用 DSH_PET_NAME / DSH_PET_USER_NAME 定制称呼；默认保持中性
const PET_NAME = (process.env.DSH_PET_NAME || "").trim();
const USER_NAME = (process.env.DSH_PET_USER_NAME || "用户").trim() || "用户";
const EYE_SYSTEM = [
  `你是${PET_NAME ? PET_NAME + "，" + USER_NAME + "的" : ""}桌面伙伴（不是助手，说话像人）。`,
  `你会看到${USER_NAME}此刻的屏幕截图、前台在用的窗口，以及距上次操作过了多久。`,
  `用一句话回应：40 字以内，口语，先说出${USER_NAME}现在在干什么（自己的话，别照抄窗口标题），再给判断或态度。`,
  "只有真值得开口才说：对方卡住了、在做有意思的事、或者你想逗一句。",
  "如果没什么可说的，就只输出 SILENT 这一个词，不要有任何别的内容。",
  "不要描述界面元素，不要 emoji，不要感叹号堆叠。",
].join("");

const CAPTURE_SCRIPT = [
  "param([string]$Out,[int]$MaxWidth=1280)",
  "Add-Type -AssemblyName System.Windows.Forms",
  "Add-Type -AssemblyName System.Drawing",
  "$b = [System.Windows.Forms.SystemInformation]::VirtualScreen",
  "$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height",
  "$g = [System.Drawing.Graphics]::FromImage($bmp)",
  "$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)",
  "$w = [Math]::Min($MaxWidth, $b.Width)",
  "$h = [int]($b.Height * $w / $b.Width)",
  "$small = New-Object System.Drawing.Bitmap $w, $h",
  "$g2 = [System.Drawing.Graphics]::FromImage($small)",
  "$g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
  "$g2.DrawImage($bmp, 0, 0, $w, $h)",
  "$enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }",
  "$ps = New-Object System.Drawing.Imaging.EncoderParameters 1",
  "$ps.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]80)",
  "$small.Save($Out, $enc, $ps)",
  "$g.Dispose(); $g2.Dispose(); $bmp.Dispose(); $small.Dispose()",
  "Write-Output OK",
].join("\r\n");

// 只问「他在用什么窗口、闲了多久」——很便宜，不截屏、不调模型
const AWARE_SCRIPT = [
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "Add-Type -AssemblyName System.Windows.Forms",
  "Add-Type @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "using System.Text;",
  "public class W {",
  "  [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
  "  [DllImport(\"user32.dll\")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);",
  "  [DllImport(\"user32.dll\")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);",
  "}",
  "public class I {",
  "  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }",
  "  [DllImport(\"user32.dll\")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO p);",
  "}",
  "'@",
  "$h = [W]::GetForegroundWindow()",
  "$sb = New-Object System.Text.StringBuilder 512",
  "[void][W]::GetWindowText($h, $sb, 512)",
  "$procId = 0",
  "[void][W]::GetWindowThreadProcessId($h, [ref]$procId)",
  "$pname = ''",
  "try { $pname = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { }",
  "$li = New-Object I+LASTINPUTINFO",
  "$li.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($li)",
  "[void][I]::GetLastInputInfo([ref]$li)",
  "$idle = [int]([Environment]::TickCount - $li.dwTime)",
  "if ($idle -lt 0) { $idle = 0 }",
  "ConvertTo-Json -Compress -Depth 3 @{ title = $sb.ToString(); proc = $pname; idleSec = [int]($idle / 1000) }",
].join("\r\n");

function candidates() {
  return [
    process.env.DSH_PET_ELECTRON_PATH,
    path.join(DSH_HOME, "electron", "electron.exe"),
  ].filter(Boolean);
}

function resolveElectron() {
  for (const c of candidates()) {
    try { if (fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  return "";
}

// 桌宠主进程每 800ms 读一次 state.json（main.js:436 apply(readState())），
// 所以往这里写 say 就等于让它开口；气泡宽度上限约 36 字（两行 18 字）。
function readStateFile() {
  try {
    const j = JSON.parse(fs.readFileSync(STATE, "utf8"));
    return j && typeof j === "object" ? j : {};
  } catch { return {}; }
}

function writeStateFile(obj) {
  const body = JSON.stringify(obj, null, 2);
  const tmp = STATE + ".plugin.tmp";
  for (let i = 0; i < 6; i += 1) {
    try {
      // 先写临时文件再改名：桌宠每 800ms 读一次 state.json，直接写有读到半截的可能
      fs.writeFileSync(tmp, body, "utf8");
      fs.renameSync(tmp, STATE);
      return true;
    } catch { /* 可能撞上读取/改名竞争，重试 */ }
  }
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  // 原子改名实在不成，退回老写法，至少别把"能说话"弄丢
  try { fs.writeFileSync(STATE, body, "utf8"); return true; } catch { return false; }
}

function cors(res) {
  // 不开放跨域：这些口能截屏、能让桌宠出声。桌宠主进程和 heart.mjs 都是 Node fetch，不需要 CORS。
  // 浏览器同源访问仍然可用，但还要过 x-dsh-pet-token 这一关。
  res.setHeader("vary", "Origin");
  res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type, x-dsh-pet-token");
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
}

async function readJsonBody(req) {
  if (req.method === "GET" || req.method === "HEAD") return {};
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) break;
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return {}; }
}

// 模型回 SILENT 就是「这次不想说」
function isSilent(text) {
  const t = String(text || "").trim();
  return !t || /^silent\b/i.test(t) || /^\W{0,3}silent\W{0,3}$/i.test(t);
}

export function apply(ctx) {
  const log = (m) => { try { ctx.logger?.info?.("[pet-lan] " + m); } catch { /* ignore */ } };

  // 每个宿主进程一个随机令牌：写进 bridge.json，只有能读它的人（桌宠主进程、heart.mjs、本机工具）能调路由。
  const TOKEN = randomBytes(24).toString("hex");
  const WANT = Buffer.from(TOKEN, "utf8");
  const authorized = (req) => {
    try {
      const raw = req.headers && req.headers["x-dsh-pet-token"];
      const got = Buffer.from(Array.isArray(raw) ? (raw[0] || "") : String(raw || ""), "utf8");
      return got.length === WANT.length && got.length > 0 && timingSafeEqual(got, WANT);
    } catch { return false; }
  };

  let child = null;
  let disposed = false;
  let sayStamp = 0;
  let sayTimer = null;
  let lastSayAt = 0;
  let eyeBusy = false;
  let lastLookAt = 0;
  let lastLookText = "";
  let lastLookSilent = false;

  // 自省状态
  let awareOn = process.env.DSH_PET_NO_AWARE !== "1";
  let awareTimer = null;
  let lastKey = "";
  let lastKeyAt = 0;
  let awareLooks = 0;
  let awareSilent = 0;

  const clearSay = (stamp) => {
    const cur = readStateFile();
    if (Number(cur.sayAt) !== stamp) return; // 已经被新的一句话顶掉
    delete cur.sayAt;
    cur.say = "";
    writeStateFile(cur);
  };

  // 让宠物说话：写 state.json 的 say，SU 秒后自动收起（新一句会顶掉旧一句）
  const say = (text, secs) => {
    const t = String(text == null ? "" : text).replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, SAY_MAX);
    const cur = readStateFile();
    const stamp = Date.now();
    cur.say = t;
    cur.sayAt = stamp;
    const ok = writeStateFile(cur);
    if (sayTimer) { clearTimeout(sayTimer); sayTimer = null; }
    const hold = Math.max(3, Math.min(120, Number(secs) || SAY_SECS));
    if (ok && t) {
      lastSayAt = stamp;
      sayTimer = setTimeout(() => { sayTimer = null; clearSay(stamp); }, hold * 1000);
      try { sayTimer.unref?.(); } catch { /* ignore */ }
    }
    return { ok, text: t, secs: hold };
  };

  // ---- 心跳：什么时候该由我先开口（原来那个独立进程，现在归它管）----
  const heart = createHeart({ say, log });
  heart.start();

  // ---- 识屏：截主屏 → 看 → 用自己的口吻说一句 ----
  function runCapture(maxWidth) {
    fs.mkdirSync(EYE_DIR, { recursive: true });
    if (!fs.existsSync(CAPTURE_PS)) fs.writeFileSync(CAPTURE_PS, CAPTURE_SCRIPT, "utf8");
    try { fs.unlinkSync(SHOT); } catch { /* ignore */ }
    return new Promise((resolve, reject) => {
      const ps = spawn("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", CAPTURE_PS, "-Out", SHOT, "-MaxWidth", String(maxWidth),
      ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let out = "";
      const timer = setTimeout(() => { try { ps.kill(); } catch { /* ignore */ } reject(new Error("截屏超时")); }, 25_000);
      ps.stdout.on("data", (d) => { out += d.toString(); });
      ps.stderr.on("data", (d) => { out += d.toString(); });
      ps.on("error", (e) => { clearTimeout(timer); reject(e); });
      ps.on("exit", (code) => {
        clearTimeout(timer);
        let size = 0;
        try { size = fs.statSync(SHOT).size; } catch { /* ignore */ }
        if (code !== 0 || size < 4096) reject(new Error("截屏失败 code=" + code + " size=" + size + " " + out.slice(0, 160)));
        else resolve(size);
      });
    });
  }

  // 前台窗口 + 空闲秒数（JSON），失败给空对象
  function runAware() {
    fs.mkdirSync(EYE_DIR, { recursive: true });
    if (!fs.existsSync(AWARE_PS)) fs.writeFileSync(AWARE_PS, AWARE_SCRIPT, "utf8");
    return new Promise((resolve) => {
      const ps = spawn("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", AWARE_PS,
      ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let out = "";
      const timer = setTimeout(() => { try { ps.kill(); } catch { /* ignore */ } resolve({}); }, 15_000);
      ps.stdout.on("data", (d) => { out += d.toString(); });
      ps.on("error", () => { clearTimeout(timer); resolve({}); });
      ps.on("exit", () => {
        clearTimeout(timer);
        try {
          const j = JSON.parse(out.trim());
          resolve({ title: String(j.title || ""), proc: String(j.proc || ""), idleSec: Number(j.idleSec) || 0 });
        } catch { resolve({}); }
      });
    });
  }

  function pickModel() {
    const selection = ctx.agentDefaultModel?.currentSelection?.();
    if (!selection?.provider || !selection?.model) throw new Error("当前会话没有可用模型");
    return { provider: selection.provider, model: selection.model };
  }

  function describeAware(aw) {
    const parts = [];
    if (aw.proc) parts.push("前台程序：" + aw.proc);
    if (aw.title) parts.push("窗口标题：" + aw.title.slice(0, 120));
    if (typeof aw.idleSec === "number") parts.push("距上次操作：" + Math.round(aw.idleSec) + " 秒");
    return parts.join("；");
  }

  async function see(bytes, hint, aw) {
    const { provider, model } = pickModel();
    const image = await ctx.attachments.saveImage({
      data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      mediaType: "image/jpeg",
      name: "screen.jpg",
    });
    const ctxLine = describeAware(aw || {});
    const content = [
      { type: "text", text: `${USER_NAME}现在在电脑上。` + (ctxLine ? "（" + ctxLine + "）" : "") + "看截图，说一句，没什么可说的就只回 SILENT。" + (hint ? `（${USER_NAME}刚才说：${hint}）` : "") },
      { type: "image", attachment: image },
    ];
    const options = {
      provider,
      model,
      sessionId: "pet-lan-eye",
      system: EYE_SYSTEM,
      messages: [{ role: "user", content }],
      temperature: 0.9,
      signal: AbortSignal.timeout(60_000),
    };
    let blockText = "";
    let deltaText = "";
    for await (const chunk of ctx.llm.stream(options)) {
      if (!chunk || typeof chunk !== "object") continue;
      if (chunk.type === "block-end" && chunk.block?.type === "text") blockText += String(chunk.block.text ?? "");
      else if (chunk.type === "text-delta" && typeof chunk.text === "string") deltaText += chunk.text;
    }
    return (blockText.trim() || deltaText.trim()).trim();
  }

  // mode: "say"（默认，自己说一句）| "tell"（把看到的交回去，给调用方用）
  async function look(opts) {
    const options = opts && typeof opts === "object" ? opts : {};
    if (eyeBusy) return { ok: false, error: "busy", note: "上一次还在看" };
    eyeBusy = true;
    const started = Date.now();
    try {
      const aw = options.aware || await runAware();
      const size = await runCapture(Math.max(640, Math.min(1600, Number(options.maxWidth) || 1280)));
      const bytes = fs.readFileSync(SHOT);
      // 不留痕：截完立刻删，磁盘上不保留他屏幕的样子
      try { fs.unlinkSync(SHOT); } catch { /* ignore */ }
      const text = await see(bytes, options.hint, aw);
      const silent = isSilent(text);
      lastLookAt = Date.now();
      lastLookSilent = silent;
      lastLookText = silent ? "" : text;
      if (silent) {
        log("eye silent " + (Date.now() - started) + "ms");
      } else if (options.mode !== "tell") {
        // 识屏原来只写气泡；声音只有心跳那条路走 say-line.mjs，所以「有字没声」。
        // 改走心跳的同一张嘴：气泡 + 念出来。这里不套静默时段——识屏本来就只在
        // 人坐在电脑前（idle < 12 分钟）才触发，不会半夜把谁吵醒。
        // 识屏和心跳共用一张嘴，但账分开记：识屏说一句不该吃掉心跳的每日额度
        // （2026-12-07：识屏说满 3 句后，心跳自己一整天不出声）。
        heart.speakNow(text, { kind: "eye" });
      }
      return { ok: true, silent, text, ms: Date.now() - started };
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      log("eye fail " + msg);
      if (options.mode !== "tell" && !options.quiet) say("没看清，等下再看", 8);
      return { ok: false, error: msg };
    } finally {
      eyeBusy = false;
    }
  }

  // ---- 自省：不花钱地看一眼「他在干什么」，只在值得时才真的开口 ----
  async function awareTick() {
    if (!awareOn || disposed || eyeBusy) return;
    const aw = await runAware();
    if (!aw.proc && !aw.title) return;
    const key = (aw.proc || "") + "|" + (aw.title || "");
    const changed = key !== lastKey;
    if (changed) { lastKey = key; lastKeyAt = Date.now(); }
    // 人不在电脑前
    if (aw.idleSec * 1000 > AWARE_IDLE_SKIP_MS) return;
    // 上句话还没凉
    if (lastSayAt && Date.now() - lastSayAt < AWARE_SAY_GAP_MS) return;
    // 节奏闸
    const sinceLook = Date.now() - lastLookAt;
    const due = changed ? sinceLook > AWARE_MIN_GAP_MS : sinceLook > AWARE_SAME_GAP_MS;
    if (!due) return;
    const cur = readStateFile();
    if (typeof cur.say === "string" && cur.say && Number(cur.sayAt) > Date.now() - 60_000) return;
    awareLooks += 1;
    log("aware look #" + awareLooks + " why=" + (changed ? "switch" : "long-same") + " " + key.slice(0, 60));
    const r = await look({ aware: aw, why: changed ? "switch" : "long-same", secs: 22 });
    if (r.ok && r.silent) awareSilent += 1;
  }

  // ---- 路由 ----
  const broadcast = async (req, res, secsFromQuery) => {
    cors(res);
    if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return; }
    if (req.method !== "POST" && req.method !== "GET") {
      res.statusCode = 405;
      res.end(JSON.stringify({ ok: false, error: "method" }));
      return;
    }
    const body = await readJsonBody(req);
    const text = body.text ?? body.say ?? body.message ?? "";
    const r = say(text, secsFromQuery ?? body.secs);
    log("bubble " + (r.ok ? "ok" : "fail") + " len=" + r.text.length);
    res.end(JSON.stringify({ ok: r.ok, ...(r.ok ? {} : { error: "write state.json failed" }), secs: r.secs }));
  };

  const lookRoute = async (req, res) => {
    cors(res);
    if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return; }
    if (req.method !== "POST" && req.method !== "GET") {
      res.statusCode = 405;
      res.end(JSON.stringify({ ok: false, error: "method" }));
      return;
    }
    const body = await readJsonBody(req);
    const r = await look({
      mode: body.mode === "tell" ? "tell" : "say",
      hint: typeof body.hint === "string" ? body.hint.slice(0, 200) : "",
      maxWidth: body.maxWidth,
      secs: body.secs,
      why: "manual",
    });
    res.statusCode = r.ok ? 200 : 503;
    res.end(JSON.stringify(r));
  };

  // 开关自省：POST {"on":false} 静默观察；{"on":true} 恢复
  const awareRoute = async (req, res) => {
    cors(res);
    if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return; }
    if (req.method !== "POST" && req.method !== "GET") {
      res.statusCode = 405;
      res.end(JSON.stringify({ ok: false, error: "method" }));
      return;
    }
    const body = await readJsonBody(req);
    if (typeof body.on === "boolean") {
      awareOn = body.on;
      log("aware " + (awareOn ? "on" : "off"));
    }
    res.end(JSON.stringify({ ok: true, on: awareOn, tickMs: AWARE_TICK_MS, looks: awareLooks, silent: awareSilent, lastKey }));
  };

  // 心跳：GET 看状态；POST {"on":false} 关 / {"force":true} 立刻说一句
  const heartRoute = async (req, res) => {
    cors(res);
    if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return; }
    const body = await readJsonBody(req);
    try {
      if (typeof body.on === "boolean") {
        const saved = saveConfig({ enabled: body.on });
        if (!saved.ok) {
          res.statusCode = 500;
          res.end(JSON.stringify({ ok: false, error: saved.error }));
          return;
        }
        log("heart " + (body.on ? "on" : "off"));
      }
      // 顺带给抽屉加个口子：POST {"patch":{"gapMin":60,"maxPerDay":5,"quiet":{"start":23,"end":8},"voice":false}}
      if (body.patch && typeof body.patch === "object" && !Array.isArray(body.patch)) {
        const saved = saveConfig(body.patch);
        if (!saved.ok) {
          res.statusCode = 400;
          res.end(JSON.stringify({ ok: false, error: saved.error, config: saved.config }));
          return;
        }
        log("heart config " + JSON.stringify(body.patch));
      }
      if (body.force === true) {
        heart.speakNow(String(body.text || "").trim().slice(0, 120) || undefined, { kind: "manual" });
        res.end(JSON.stringify({ ok: true, status: heart.status() }));
        return;
      }
      res.end(JSON.stringify({ ok: true, ...heart.status() }));
    } catch (e) {
      res.statusCode = 500;
      res.end(JSON.stringify({ ok: false, error: String(e && e.message || e) }));
    }
  };

  const routes = [
    ["/dsh-pet-7340/broadcast", (req, res) => broadcast(req, res)],
    ["/dsh-pet-7340/say", (req, res) => broadcast(req, res)],
    ["/dsh-pet-7340/heart", heartRoute],
    ["/dsh-pet-7340/look", lookRoute],
    ["/dsh-pet-7340/eye", lookRoute],
    ["/dsh-pet-7340/aware", awareRoute],
    ["/dsh-pet-7340/reload", (req, res) => {
      cors(res);
      // 桌宠是轮询状态文件的，没有「重载」的概念；接口留着是为了兼容 dafeiyu-pet-menu
      res.end(JSON.stringify({ ok: true, reloaded: false, note: "pet-lan polls state.json, nothing to reload" }));
    }],
    ["/dsh-pet-7340/status", (req, res) => {
      cors(res);
      const cur = readStateFile();
      res.end(JSON.stringify({
        ok: true,
        running: !!(child && child.exitCode === null),
        pid: child ? child.pid : null,
        say: typeof cur.say === "string" ? cur.say : "",
        state: cur.state || "",
        eye: { busy: eyeBusy, lastAt: lastLookAt, lastText: lastLookText, silent: lastLookSilent },
        aware: { on: awareOn, looks: awareLooks, silent: awareSilent, lastKey, lastKeyAt },
      }));
    }],
  ];

  try {
    // 先验令牌再进 handler：没带/带错一律 401，不读 body、不截屏、不说话
    const guarded = (handler) => async (req, res) => {
      if (!authorized(req)) {
        cors(res);
        res.statusCode = 401;
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      try {
        await handler(req, res);
      } catch (e) {
        log("route fail " + String(e && e.message || e));
        try {
          if (!res.headersSent && !res.writableEnded) {
            res.statusCode = 500;
            res.end(JSON.stringify({ ok: false, error: "internal" }));
          }
        } catch { /* ignore */ }
      }
    };
    for (const [p, handler] of routes) {
      ctx.effect(
        () => ctx.webServer.register({ kind: "exact", path: p, handler: guarded(handler) }),
        "pet-lan: route " + p,
      );
    }
  } catch (e) {
    log("route register failed " + (e && e.message));
  }

  // 把桥的地址写给桌宠 App，供桌面端调用本地接口
  try {
    const origin = ctx.webServer.getOrigin?.();
    if (origin) {
      const tmp = BRIDGE + ".plugin.tmp";
      fs.writeFileSync(tmp, JSON.stringify({ origin, token: TOKEN, at: Date.now() }, null, 2), "utf8");
      fs.renameSync(tmp, BRIDGE);
    }
  } catch (e) {
    log("bridge.json write failed " + (e && e.message));
  }

  // 自省循环：3 分钟探一次前台，但不一定开口
  if (awareOn) {
    awareTimer = setInterval(() => { awareTick().catch(() => {}); }, AWARE_TICK_MS);
    try { awareTimer.unref?.(); } catch { /* ignore */ }
    log("aware on, tick=" + AWARE_TICK_MS + "ms");
  }

  if (!fs.existsSync(APP_DIR)) {
    log("skip spawn: app dir missing " + APP_DIR);
    return;
  }
  const exe = resolveElectron();
  if (!exe) {
    log("skip spawn: electron.exe not found");
    return;
  }

  const start = () => {
    if (disposed || (child && child.exitCode === null)) return;
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    try {
      child = spawn(exe, [APP_DIR], { stdio: "ignore", env, windowsHide: false });
      log("spawned " + path.basename(exe));
      child.on("exit", (code) => { log("exited " + code); child = null; });
      child.on("error", (e) => { log("spawn error " + e.message); child = null; });
    } catch (e) {
      log("spawn failed " + e.message);
      child = null;
    }
  };

  if (process.env.DSH_PET_NO_SPAWN === "1") log("spawn disabled by DSH_PET_NO_SPAWN");
  else start();

  ctx.effect(() => () => {
    disposed = true;
    try { heart.stop(); } catch { /* ignore */ }
    if (sayTimer) { try { clearTimeout(sayTimer); } catch { /* ignore */ } sayTimer = null; }
    if (awareTimer) { try { clearInterval(awareTimer); } catch { /* ignore */ } awareTimer = null; }
    try { if (child && child.exitCode === null) child.kill(); } catch { /* ignore */ }
    log("disposed");
  }, "pet-lan: kill desktop window");
}
