/**
 * heart.js —— 心跳：什么时候该由我先开口。
 *
 * 从独立进程 heart.mjs 搬进桌宠插件后，这里只剩「判断 + 出声」，
 * 说话本身走 pet-lan 的气泡（say）和 say-line.mjs（声音）。
 *
 * 数据默认放在 <DSH_HOME>/heart/（DSH_HOME 未设时为 ~/.dsh/heart/），
 * 这样命令行 heart.mjs 还能改抽屉：
 *   threads.json  手上还没收尾的事
 *   book.json     节流账（上次开口 / 今天几次）
 *   heart.json    规则（间隔、静默时段、每日上限）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// DSH_HOME 没设时回到 DSH 的默认数据目录
const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
// 换目录只为测试（DSH_HEART_DIR 指向临时目录，别把真账本写脏）
const DIR = process.env.DSH_HEART_DIR || path.join(HOME, 'heart')
const BOOK = path.join(DIR, 'book.json')
const CFG = path.join(DIR, 'heart.json')
const THREADS = path.join(DIR, 'threads.json')
const LOG = path.join(DIR, 'log.md')
const SESSIONS = path.join(HOME, 'sessions')
const SAY = path.join(HOME, 'tts', 'say-line.mjs')
const NODE_CANDIDATES = [
  process.env.DSH_HEART_NODE,
  ...(process.versions.electron ? [] : [process.execPath]),
  process.platform === 'win32' ? 'C:\\Program Files\\nodejs\\node.exe' : '/usr/local/bin/node',
].filter(Boolean)

export const DEFAULTS = {
  enabled: true,
  gapMin: 90,
  listenMin: 20,
  awayMin: 240,
  quiet: { start: 23, end: 9 },
  maxPerDay: 3,
  voice: true,
}

const TICK_MS = 4 * 60 * 1000
const now = () => Date.now() / 1000

function readJson(file, fallback) {
  try {
    // 带 BOM 的 JSON 会让 JSON.parse 直接抛（PowerShell 写文件时很常见）
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch { return fallback }
}
function writeJson(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch { return false }
}

function today() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * 「那一天」从静默结束的时刻算起，不是零点。
 *
 * 静默是 23:00–09:00，所以 00:30 说的那句话属于「昨晚」，不该吃掉今天的额度。
 * 按自然日算就会出现：凌晨说了 3 句 → 白天天一亮就直接「今天已经说 3 次」，
 * 一整天哑掉（2026-12-07 就是这样）。把时间往回拨 quiet.end 小时再取日期，
 * 9 点前算前一天，9 点后算当天，跟人的直觉一致。
 */
function dayKey(d = new Date()) {
  const end = cfg().quiet.end
  const t = new Date(d.getTime() - end * 3600 * 1000)
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`
}

export function cfg() {
  const c = { ...DEFAULTS, ...readJson(CFG, {}) }
  c.quiet = { ...DEFAULTS.quiet, ...(c.quiet || {}) }
  return c
}

const CFG_LIMITS = {
  gapMin: [1, 1440],
  listenMin: [1, 1440],
  awayMin: [1, 1440],
  maxPerDay: [0, 24],
}

/**
 * 改抽屉设置（heart.json），只认已知字段、越界就夹到合法范围，写失败不动原文件。
 * @param {Record<string, any>} patch
 * @returns {{ ok: boolean, config: any, error?: string }}
 */
export function saveConfig(patch = {}) {
  const cur = cfg()
  const next = { ...cur, quiet: { ...cur.quiet } }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: 'patch 必须是对象', config: cur }
  }
  const known = new Set(['enabled', 'voice', 'gapMin', 'listenMin', 'awayMin', 'maxPerDay', 'quiet'])
  const unknown = Object.keys(patch).filter((k) => !known.has(k))
  if (unknown.length) return { ok: false, error: '未知字段：' + unknown.join('、'), config: cur }
  const errors = []
  for (const key of ['enabled', 'voice']) {
    if (!(key in patch)) continue
    if (typeof patch[key] !== 'boolean') { errors.push(`${key} 必须是 true/false`); continue }
    next[key] = patch[key]
  }
  for (const key of ['gapMin', 'listenMin', 'awayMin', 'maxPerDay']) {
    if (!(key in patch)) continue
    const n = Number(patch[key])
    if (!Number.isFinite(n)) { errors.push(`${key} 必须是数字`); continue }
    const [lo, hi] = CFG_LIMITS[key]
    next[key] = Math.min(hi, Math.max(lo, Math.round(n)))
  }
  if ('quiet' in patch) {
    const q = patch.quiet
    if (!q || typeof q !== 'object' || Array.isArray(q)) errors.push('quiet 必须是 {start,end}')
    else {
      const bad = Object.keys(q).filter((k) => k !== 'start' && k !== 'end')
      if (bad.length) errors.push('quiet 只认 start/end：' + bad.join('、'))
      for (const key of ['start', 'end']) {
        if (!(key in q)) continue
        const n = Number(q[key])
        if (!Number.isFinite(n)) { errors.push(`quiet.${key} 必须是数字`); continue }
        // 整点小时：0–23；start === end 当作全天静默，保留原值语义
        next.quiet[key] = Math.min(23, Math.max(0, Math.round(n)))
      }
    }
  }
  if (errors.length) return { ok: false, error: errors.join('；'), config: cur }
  if (!writeJson(CFG, next)) return { ok: false, error: '写入 heart.json 失败', config: cur }
  return { ok: true, config: next }
}

export function book() {
  const b = {
    lastSpeak: 0,
    date: dayKey(),
    count: 0,
    eyeCount: 0,
    lastEyeSpeak: 0,
    lastSayAny: 0,
    ...readJson(BOOK, {}),
  }
  // 两本账分开：count = 心跳自己开口的次数（吃 maxPerDay），
  // eyeCount = 识屏看见什么顺口说的次数（另有 6 分钟看图 / 8 分钟连嘴的闸）。
  // 以前两者共用一个 count，识屏说满 3 句，心跳就一整天哑掉。
  if (b.date !== dayKey()) { b.date = dayKey(); b.count = 0; b.eyeCount = 0 }
  return b
}

export function threads() {
  const t = readJson(THREADS, [])
  return Array.isArray(t) ? t : []
}
export function openThreads() { return threads().filter((t) => t && !t.done) }

function isQuiet(c, d = new Date()) {
  const h = d.getHours()
  const { start, end } = c.quiet
  return start > end ? (h >= start || h < end) : (h >= start && h < end)
}

/** 会话目录里最后一次有人动是什么时候 */
export function lastActivity() {
  let newest = 0
  const walk = (dir, depth) => {
    let ents
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) { if (depth > 0) walk(p, depth - 1); continue }
      try {
        const m = fs.statSync(p).mtimeMs / 1000
        if (m > newest) newest = m
      } catch { /* 单文件读不到就算了 */ }
    }
  }
  walk(SESSIONS, 3)
  return newest
}

export function spanText(sec) {
  const min = Math.round(sec / 60)
  if (min < 60) return `${min} 分钟`
  const hr = Math.round(min / 60)
  if (hr < 24) return `${hr} 个小时`
  return `${Math.round(hr / 24)} 天`
}

/** 该不该开口；返回 { ok, why } */
export function decide(c = cfg(), opts = {}) {
  const force = !!opts.force
  if (!c.enabled) return { ok: false, why: '关着' }
  const b = book()
  if (isQuiet(c)) return { ok: false, why: '静默时段' }
  // 心跳和识屏共用一张嘴：一分钟内刚有谁开过口，就别再叠一句
  if (!force && b.lastSayAny && now() - b.lastSayAny < 60) {
    return { ok: false, why: '刚开过口' }
  }
  const gap = now() - (b.lastSpeak || 0)
  const minGap = force ? 0 : c.gapMin * 60
  if (b.lastSpeak && gap < minGap) return { ok: false, why: `距上次开口 ${Math.round(gap / 60)} 分钟，还没到 ${c.gapMin}` }
  const cap = force ? 999 : c.maxPerDay
  if (b.count >= cap) return { ok: false, why: `今天已经说了 ${b.count} 次，到上限了` }
  const act = lastActivity()
  if (!act) return { ok: false, why: '找不到会话活动记录' }
  const idle = now() - act
  if (!force && idle < (c.listenMin ?? 20) * 60) {
    return { ok: false, why: `${Math.round(idle / 60)} 分钟前就有人在动，我在场，直接说就行` }
  }
  if (idle > c.awayMin * 60) return { ok: false, why: `${spanText(idle)}没动静，他不在` }
  return { ok: true, why: `安静了 ${spanText(idle)}` }
}

/** 造一句：手上有事就提事，没事就只报个存在 */
export function pickLine() {
  const open = openThreads()
  const b = book()
  const h = new Date().getHours()
  const since = b.lastSpeak ? now() - b.lastSpeak : 0
  if (open.length >= 2) return `手上还压着 ${open.length} 件：${open[0].text}…，要我先动哪个。`
  if (open.length === 1) return `「${open[0].text}」还搁着，你一句话我就接着做。`
  if (since > 24 * 3600) return `${spanText(since)}没听见你动静，我还在。`
  if (h >= 22 || h < 2) return `${h}点了，还亮着？`
  return `我醒着，有事喊我。`
}

export function logLine(msg) {
  try {
    const d = new Date()
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    fs.mkdirSync(DIR, { recursive: true })
    fs.appendFileSync(LOG, `- ${today()} ${hh}:${mm} ${msg}\n`, 'utf8')
  } catch { /* 记不上不影响说话 */ }
}

function resolveNode() {
  for (const c of NODE_CANDIDATES) {
    try { if (fs.existsSync(c)) return c } catch { /* ignore */ }
  }
  // 最后从 PATH 里找：先确认文件存在，免得 spawn 发出没人处理的 error
  const name = process.platform === 'win32' ? 'node.exe' : 'node'
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    const c = path.join(dir.replace(/^"|"$/g, ''), name)
    try { if (fs.existsSync(c)) return c } catch { /* ignore */ }
  }
  return ''
}

/**
 * @param {{ say: (text: string, secs?: number) => any, log?: (m: string) => void }} deps
 *   say —— pet-lan 的气泡函数（写 state.json 的 say 字段）
 */
export function createHeart({ say, log = () => {} } = {}) {
  let timer = null
  let lastRunAt = 0
  let lastWhy = ''
  let spoken = 0

  function voice(line) {
    const c = cfg()
    if (!c.voice) return false
    const node = resolveNode()
    if (!node) { logLine('发声失败：找不到 node'); return false }
    try {
      const p = spawn(node, [SAY, line], { cwd: HOME, detached: true, stdio: 'ignore', windowsHide: true })
      p.unref()
      return true
    } catch (e) {
      logLine(`发声失败：${String(e?.message ?? e)}`)
      return false
    }
  }

  /**
   * 出声。@param {string} line @param {{ kind?: "heart"|"eye"|"manual" }} opts
   *   heart  —— 心跳自己挑的话，记 count / lastSpeak，吃每日额度
   *   eye    —— 识屏顺口说的，只记 eyeCount / lastEyeSpeak，不吃心跳额度
   *   manual —— 人让我现在说一句，两本账都不加，只更新「刚开过口」
   */
  function speakNow(line, opts = {}) {
    const kind = opts.kind === "eye" || opts.kind === "manual" ? opts.kind : "heart"
    const text = String(line || '').trim() || pickLine()
    if (typeof say === 'function') {
      try { say(text, 22) } catch { /* 气泡失败也要出声 */ }
    }
    voice(text)
    const t = now()
    const b = book()
    b.lastSayAny = t
    if (kind === 'heart') { b.lastSpeak = t; b.count += 1 }
    else if (kind === 'eye') { b.lastEyeSpeak = t; b.eyeCount += 1 }
    writeJson(BOOK, b)
    spoken += 1
    logLine(`${kind === 'heart' ? '说' : kind === 'eye' ? '识屏说' : '手动说'}：${text}`)
  }

  /** 一次判断；force = 手动「现在说一句」 */
  function tick(opts = {}) {
    if (opts.force) { speakNow(pickLine(), { kind: "manual" }); return { ok: true, forced: true } }
    const c = cfg()
    const d = decide(c)
    lastRunAt = Date.now()
    lastWhy = d.why
    if (!d.ok) return d
    speakNow(pickLine())
    return d
  }

  function start() {
    if (timer) return
    log('heart on, tick=' + TICK_MS + 'ms')
    timer = setInterval(() => { try { tick() } catch (e) { log('heart tick fail ' + String(e?.message ?? e)) } }, TICK_MS)
    try { timer.unref?.() } catch { /* ignore */ }
    // 起来后先判一次（关着就随着静默/间隔规则自己不出声）
    setTimeout(() => { try { tick() } catch { /* ignore */ } }, 30_000).unref?.()
  }

  function stop() {
    if (timer) { try { clearInterval(timer) } catch { /* ignore */ } timer = null }
  }

  function status() {
    const c = cfg()
    const b = book()
    const d = decide(c)
    const act = lastActivity()
    return {
      enabled: c.enabled,
      config: c,
      today: { count: b.count, max: c.maxPerDay },
      eyeToday: b.eyeCount || 0,
      lastSpeak: b.lastSpeak || 0,
      lastActivityAt: act,
      idleSec: act ? Math.round(now() - act) : null,
      now: d.ok ? { speak: true, why: d.why } : { speak: false, why: d.why },
      lastWhy,
      lastRunAt,
      spoken,
      threads: openThreads(),
    }
  }

  return { start, stop, tick, status, speakNow }
}

export const HEART_DIR = DIR
