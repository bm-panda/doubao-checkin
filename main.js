#!/usr/bin/env node
// main.js — 豆包「天天领额度」每日签到（不忙盒子脚本入口）
//
// 读取盒子注入的参数 JSON（process.argv[2]）：
//   1. 优先使用参数窗口里粘贴的 Cookie
//   2. 留空则自动从本机豆包电脑版 / Chrome / Edge / Brave 读取登录 Cookie
// 然后调用豆包任务面板与签到接口领取体验额度，结果通过桌面气泡通知 + stdout 输出。

import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import {
  DoubaoAuthError, DoubaoNoTaskError, doubaoCheckin, doubaoStatus, normalizeCookie,
} from './lib/doubao.js'
import { findDoubaoLogins, readDoubaoCookie } from './lib/browser-cookies.js'

const VERSION = '1.0.0'
const COUNTDOWN_SECONDS = 5
const TIME_ZONE = 'Asia/Shanghai'

function readPayload() {
  const file = process.argv[2]
  if (!file) return {}
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
}

function parseBool(value, fallback = false) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase()
    if (['true', '1', 'yes', 'on'].includes(v)) return true
    if (['false', '0', 'no', 'off', ''].includes(v)) return false
  }
  return fallback
}

function describeError(error) {
  if (error instanceof DoubaoNoTaskError) {
    const kinds = error.detail?.kinds
    return `${error.message}${kinds?.length ? `（这个账号现有任务：${kinds.join('/')}）` : ''}；工作版/飞书企业账号没有每日签到，请换个人豆包账号`
  }
  if (error instanceof DoubaoAuthError) {
    return `${error.message}，请重新登录豆包或重新复制 Cookie`
  }
  return (error && error.message) || String(error)
}

/** 解析可用 Cookie：优先参数里粘贴的，否则扫描本机豆包/浏览器登录 */
async function resolveCookie(cookieParam, log) {
  const pasted = normalizeCookie(cookieParam)
  if (pasted) return { cookie: pasted, label: '窗口填写的 Cookie', seed: pasted, preStatus: null }

  log('  正在查找本机豆包 / 浏览器登录状态…')
  const logins = await findDoubaoLogins()
  if (!logins.length) {
    throw new Error('未在本机豆包电脑版 / Chrome / Edge / Brave 找到 doubao.com 登录 Cookie；请先登录豆包，或在参数窗口粘贴 Cookie')
  }

  const notes = []
  for (const login of logins) {
    let cookie
    try {
      cookie = await readDoubaoCookie(login)
    } catch (error) {
      notes.push(`${login.label}：${error.message}`)
      continue
    }
    try {
      const preStatus = await doubaoStatus(cookie, cookie)
      return { cookie, label: login.label, seed: cookie, preStatus }
    } catch (error) {
      notes.push(`${login.label}：${describeError(error)}`)
    }
  }
  throw new Error(`本机找到 ${logins.length} 处豆包登录但都不可用：${notes.join('；')}`)
}

async function notify(apiBase, message, ok) {
  if (!apiBase) return
  try {
    const res = await fetch(`${String(apiBase).replace(/\/+$/, '')}/api/notify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        notify_type: ok ? 'success' : 'error',
        message: message.slice(0, 300),
      }),
      signal: AbortSignal.timeout(5000),
    })
    await res.text().catch(() => {})
  } catch { /* 通知失败不影响主流程 */ }
}

function waitIfInteractive(seconds) {
  const canKeySkip = Boolean(process.stdin.isTTY)
  return new Promise((resolve) => {
    let left = seconds
    let finished = false
    const width = 10
    const finish = () => {
      if (finished) return
      finished = true
      clearInterval(timer)
      if (canKeySkip) {
        process.stdin.removeListener('data', onKey)
        try { process.stdin.setRawMode?.(false) } catch { /* ignore */ }
        process.stdin.pause()
      }
      process.stdout.write(`\r${' '.repeat(60)}\r  已退出\n`)
      resolve()
    }
    const onKey = () => finish()
    if (canKeySkip) {
      process.stdin.setEncoding('utf8')
      try { process.stdin.setRawMode?.(true) } catch { /* ignore */ }
      process.stdin.resume()
      process.stdin.on('data', onKey)
    }
    const timer = setInterval(() => {
      left -= 1
      if (left <= 0) { finish(); return }
      const filled = Math.round(width * (seconds - left) / seconds)
      process.stdout.write(`\r  ${left}s ${'█'.repeat(filled)}${'░'.repeat(width - filled)}  ${canKeySkip ? '按任意键立即退出' : '即将退出'}`)
    }, 1000)
    process.stdout.write(`\r  ${seconds}s ${'░'.repeat(width)}  ${canKeySkip ? '按任意键立即退出' : '即将退出'}`)
  })
}

async function main() {
  const payload = readPayload()
  const env = payload.environment || {}
  const params = payload.params || {}
  const invokeMode = String(env.invoke_mode || 'manual')
  const apiBase = env.api_base || ''
  const outputJson = env.output_json || ''
  const wholeFlag = parseBool(params.dry_run, false)
  const startedAt = Date.now()

  console.log(`\n  豆包每日签到 · 天天领额度 v${VERSION}`)
  console.log('  ────────────────────────────────')

  let ok = false
  let finalMessage
  const detailLines = []

  try {
    const resolved = await resolveCookie(params.cookie, (line) => console.log(line))
    const { cookie, label, seed } = resolved
    console.log(`  凭据来源：${label}`)

    let st = resolved.preStatus
    if (!st) st = await doubaoStatus(cookie, seed)

    if (wholeFlag) {
      ok = true
      finalMessage = st.checkedIn
        ? `今天已经签过了（连续 ${st.continuousDays} 天，累计 ${st.totalAmount} 额度）`
        : `今天还没签到，可领 ${st.rewardAmount || 200} 额度（连续 ${st.continuousDays} 天，累计 ${st.totalAmount} 额度）`
      detailLines.push(`查询完成（未领取）`)
    } else if (st.checkedIn) {
      ok = true
      finalMessage = `今天已经签过了（连续 ${st.continuousDays} 天）`
    } else {
      const r = await doubaoCheckin(cookie, seed)
      if (r.state === 'already') {
        ok = true
        finalMessage = `今天已经签过了（连续 ${st.continuousDays} 天）`
      } else {
        let after = null
        try { after = await doubaoStatus(cookie, seed) } catch { /* 状态刷新失败不影响签到结果 */ }
        const days = (after && after.continuousDays) || st.continuousDays
        const total = after ? after.totalAmount : st.totalAmount
        ok = true
        finalMessage = `签到成功：+${r.credit ?? '?'} 额度${days ? `（连续 ${days} 天` + (total ? `，累计 ${total} 额度` : '') + '）' : ''}`
      }
    }
    console.log(`  ✅ ${finalMessage}`)
  } catch (error) {
    ok = false
    finalMessage = `签到失败：${describeError(error)}`
    console.log(`  ❌ ${finalMessage}`)
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
  for (const line of detailLines) console.log(`  ${line}`)
  console.log('  ────────────────────────────────')
  console.log(`  ${ok ? '完成：成功' : '完成：失败'}，耗时 ${elapsed}s`)

  if (invokeMode !== 'node') {
    await notify(apiBase, `豆包 ${finalMessage}`, ok)
  }

  if (outputJson) {
    try {
      await writeFile(outputJson, JSON.stringify({ code: ok ? 0 : -1, msg: `豆包 ${finalMessage}` }, null, 2), 'utf8')
    } catch (error) {
      console.log(`  ⚠  写入执行结果失败：${(error && error.message) || error}`)
      return 1
    }
  }

  if (invokeMode !== 'scheduled' && invokeMode !== 'node') {
    await waitIfInteractive(COUNTDOWN_SECONDS)
  }
  return ok ? 0 : 1
}

main().then((code) => {
  process.exitCode = code
}).catch((error) => {
  console.error('豆包签到出现未预期的错误：', error)
  process.exitCode = 1
})
