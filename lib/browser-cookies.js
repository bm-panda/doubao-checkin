// lib/browser-cookies.js — 从本机豆包电脑版 / 浏览器读取 doubao.com 登录 Cookie
//
// 豆包电脑版、Chrome、Edge、Brave 都基于 Chromium，Cookie 存在
// <用户数据>/<配置>/Cookies（或 Network/Cookies）这个 SQLite 文件里。
// Windows 下值为 v10/v11 + AES-256-GCM 加密，密钥在 Local State 的
// os_crypt.encrypted_key 里，用当前用户 DPAPI 解开。
// v20（应用绑定加密）读不了，会明确提示改用粘贴 Cookie。

import { createDecipheriv } from 'node:crypto'
import { copyFile, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const runExec = promisify(execFile)

const HOSTS = ['doubao.com', '.doubao.com', 'www.doubao.com']
const SESSION_COOKIE = 'sessionid'

export class CookieAccessDenied extends Error {
  constructor() {
    super('没有允许读取钥匙串')
  }
}

export function cookieStores(home = homedir(), platform = process.platform, env = process.env) {
  if (platform !== 'win32') return []
  const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  const roaming = env.APPDATA || join(home, 'AppData', 'Roaming')
  return [
    { label: '豆包电脑版', root: join(local, 'DoubaoWork', 'User Data') },
    { label: '豆包电脑版', root: join(roaming, 'DoubaoWork') },
    { label: '豆包', root: join(local, 'Doubao', 'User Data') },
    { label: 'Chrome', root: join(local, 'Google', 'Chrome', 'User Data') },
    { label: 'Edge', root: join(local, 'Microsoft', 'Edge', 'User Data') },
    { label: 'Brave', root: join(local, 'BraveSoftware', 'Brave-Browser', 'User Data') },
  ]
}

const exists = async (p) => stat(p).then(() => true, () => false)

async function cookieDbs(store) {
  let names
  try { names = await readdir(store.root) } catch { return [] }
  const out = []
  for (const profile of names.filter((n) => n === 'Default' || /^Profile \d+$/.test(n)).sort()) {
    for (const rel of [['Network', 'Cookies'], ['Cookies']]) {
      const file = join(store.root, profile, ...rel)
      if (await exists(file)) { out.push({ store, profile, file }); break }
    }
  }
  return out
}

const chromeTimeToMs = (t) => (t ? t - 11_644_473_600_000 : 0)

export async function readCookieDb(file) {
  const dir = await mkdtemp(join(tmpdir(), 'bm-doubao-'))
  try {
    const copy = join(dir, 'Cookies')
    await copyFile(file, copy)
    for (const ext of ['-journal', '-wal']) await copyFile(file + ext, copy + ext).catch(() => {})
    return await querySqlite(copy)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const SQL_ROWS = `select host_key, name, value, hex(encrypted_value) as ev, expires_utc / 1000 as expires_utc from cookies where host_key in (${HOSTS.map((h) => `'${h}'`).join(',')})`
const SQL_VERSION = "select value from meta where key = 'version'"

async function querySqlite(file) {
  let raw
  let version
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      raw = db.prepare(SQL_ROWS).all()
      version = Number(db.prepare(SQL_VERSION).get()?.value) || 0
    } finally {
      db.close()
    }
  } catch (error) {
    if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE' && !/node:sqlite/.test(String(error))) throw error
    // 退回系统 sqlite3
    const a = await runExec('sqlite3', ['-readonly', '-json', file, SQL_ROWS], { timeout: 20_000 })
      .then((out) => ({ ok: true, stdout: out.stdout || '', stderr: out.stderr || '' }))
      .catch((e) => ({ ok: false, stdout: '', stderr: String(e.stderr || e.message || e) }))
    const b = await runExec('sqlite3', ['-readonly', '-json', file, SQL_VERSION], { timeout: 20_000 })
      .then((out) => ({ ok: true, stdout: out.stdout || '', stderr: out.stderr || '' }))
      .catch(() => ({ ok: false, stdout: '', stderr: '' }))
    if (!a.ok) throw new Error(`读 Cookie 库失败：${a.stderr.trim()}`)
    raw = a.stdout.trim() ? JSON.parse(a.stdout) : []
    version = Number(b.stdout.trim()) || 0
  }
  return {
    rows: raw.map((r) => ({
      host_key: r.host_key,
      name: r.name,
      value: r.value ?? '',
      encrypted_value: Buffer.from(r.ev ?? '', 'hex'),
      expires_utc: Number(r.expires_utc) || 0,
    })),
    version,
  }
}

const alive = (r, now) => {
  const ms = chromeTimeToMs(r.expires_utc)
  return !ms || ms > now
}

/** 只找哪些地方登录着豆包（不解密） */
export async function findDoubaoLogins(home = homedir(), platform = process.platform, now = Date.now()) {
  const out = []
  for (const store of cookieStores(home, platform)) {
    const dbs = await cookieDbs(store)
    for (const db of dbs) {
      const { rows } = await readCookieDb(db.file).catch(() => ({ rows: [] }))
      if (rows.some((r) => r.name === SESSION_COOKIE && alive(r, now))) {
        out.push({
          label: dbs.length > 1 && db.profile !== 'Default' ? `${store.label}（${db.profile}）` : store.label,
          db,
        })
      }
    }
  }
  return out
}

async function winKey(root) {
  const state = JSON.parse(await readFile(join(root, 'Local State'), 'utf8'))
  const enc = Buffer.from(state.os_crypt?.encrypted_key ?? '', 'base64')
  if (enc.subarray(0, 5).toString() !== 'DPAPI') throw new Error('Local State 里没有能用的 Cookie 密钥')
  const script = "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:BMS_BLOB); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))"
  const r = await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, BMS_BLOB: enc.subarray(5).toString('base64') },
    timeout: 30_000,
  }).then(
    (out) => ({ ok: true, stdout: out.stdout || '', stderr: out.stderr || '' }),
    (error) => ({ ok: false, stdout: '', stderr: String((error && error.stderr) || (error && error.message) || error) }),
  )
  if (!r.ok || !r.stdout.trim()) throw new Error(`解不开 Cookie 密钥：${r.stderr.trim() || 'PowerShell 没有返回结果'}`)
  return Buffer.from(r.stdout.trim(), 'base64')
}

/** 解开一个 Cookie 值。读不了（如 v20）返回 null */
export function decryptCookie(enc, key, platform, dbVersion) {
  const tag = enc.subarray(0, 3).toString()
  if (tag !== 'v10' && tag !== 'v11') return null
  let plain
  if (platform === 'win32') {
    const nonce = enc.subarray(3, 15)
    const body = enc.subarray(15, enc.length - 16)
    const d = createDecipheriv('aes-256-gcm', key, nonce)
    d.setAuthTag(enc.subarray(enc.length - 16))
    plain = Buffer.concat([d.update(body), d.final()])
  } else {
    throw new Error('仅支持 Windows 本机 Cookie 读取')
  }
  return (dbVersion >= 24 ? plain.subarray(32) : plain).toString('utf8')
}

/** 读出一处登录的完整 Cookie 串（a=1; b=2） */
export async function readDoubaoCookie(login, platform = process.platform, now = Date.now(), testKey) {
  const { rows, version } = await readCookieDb(login.db.file)
  let key = testKey
  const byName = new Map()
  let unreadable = 0
  for (const r of rows.filter((x) => alive(x, now))) {
    let value = r.value
    if (!value && r.encrypted_value.length) {
      if (!key) key = await winKey(login.db.store.root)
      try { value = decryptCookie(r.encrypted_value, key, platform, version) } catch { value = null }
    }
    if (value === null) { unreadable += 1; continue }
    const prev = byName.get(r.name)
    if (!prev || r.host_key.length > prev.host.length) byName.set(r.name, { host: r.host_key, value })
  }
  if (!byName.get(SESSION_COOKIE)?.value) {
    throw new Error(unreadable ? `${login.label} 用的是新的加密方式，读不了：请在窗口里手动粘贴 Cookie` : `${login.label} 里的豆包登录不完整`)
  }
  return [...byName].map(([n, v]) => `${n}=${v.value}`).join('; ')
}
