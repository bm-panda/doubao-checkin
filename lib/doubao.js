// lib/doubao.js — 豆包「天天领额度」每日签到接口
//
//   POST https://www.doubao.com/alice/ug/campaign/v3/detail/        任务面板（含今天签没签）
//   POST https://www.doubao.com/alice/ug/campaign/landing/checkin   领取（服务端幂等）
//
// 鉴权只需要 doubao.com 的登录 Cookie。请求带豆包电脑版网页的平台参数。
// 只有个人账号有签到；工作版（DoubaoWork）/飞书企业账号的任务面板里没有 daily_signin。

import { createHash } from 'node:crypto'

const DETAIL_URL = 'https://www.doubao.com/alice/ug/campaign/v3/detail/'
const CHECKIN_URL = 'https://www.doubao.com/alice/ug/campaign/landing/checkin'
const CAMPAIGN_GROUP = 'pc_incentive_task_mvp_v3'
const LOGIN_INVALID = 710012001
/** 服务端认这个 Cookie，但这个账号没有可领的签到活动 */
const NO_ACTIVITY = 710010702
const TIMEOUT_MS = 20_000

const CLIENT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DoubaoDesktop/2.32.6 Chrome/147.0.7727.149 Safari/537.36'
const COMMON_PARAMS = {
  version_code: '20800',
  language: 'zh',
  device_platform: 'web',
  doubao_device_platform: 'web',
  aid: '497858',
  real_aid: '497858',
  pkg_type: 'release_version',
  pc_version: '2.32.6',
  doubao_pc_version: '5.72.66',
  samantha_web: '1',
  web_platform: 'desktop',
  'use-olympus-account': '1',
  web_tab_id: '0',
}

export class DoubaoAuthError extends Error {}
export class DoubaoNoTaskError extends Error {
  constructor(message, detail) {
    super(message)
    this.code = 'DOUBAO_NO_TASK'
    this.detail = detail
  }
}

/** 每个账号一组稳定的网页标识（由这个账号自己的种子派生） */
export function deviceIdsFor(seed) {
  const h = createHash('sha256').update(`doubao-dev:${seed}`).digest()
  return {
    web_id: '76' + [...h.subarray(0, 8)].map((b) => b % 10).join(''),
    tea_uuid: [...h.subarray(8, 16)].map((b) => b % 10).join('').padEnd(16, '7'),
  }
}

function apiUrl(base, seed) {
  return `${base}?${new URLSearchParams({ ...COMMON_PARAMS, ...deviceIdsFor(seed), device_id: '', region: '', sys_region: '' })}`
}

/** 用户粘贴的可能是整行 "Cookie: a=b; c=d"：规整成 "a=b; c=d" */
export function normalizeCookie(raw) {
  return String(raw || '').replace(/^\s*cookie\s*:\s*/i, '').replace(/[\r\n]+/g, ' ').replace(/\s*;\s*/g, '; ').replace(/;\s*$/, '').trim()
}

async function post(url, cookie, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      Referer: 'https://www.doubao.com/pc/agent-explore',
      Origin: 'https://www.doubao.com',
      'User-Agent': CLIENT_UA,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  try {
    const json = JSON.parse(text)
    if (json && typeof json === 'object') return json
  } catch { /* 非 JSON */ }
  throw new Error(`豆包接口返回无法解析（HTTP ${res.status}）`)
}

/** 签到状态（detail 接口）。Cookie 不对抛 DoubaoAuthError；没签到活动抛 DoubaoNoTaskError */
export async function doubaoStatus(cookie, seed = cookie) {
  const body = await post(apiUrl(DETAIL_URL, seed), cookie, { campaign_group_code: CAMPAIGN_GROUP })
  const code = Number(body.code)
  if (code === LOGIN_INVALID) throw new DoubaoAuthError('豆包登录已过期（Cookie 失效）')
  if (code !== 0) throw new Error(`豆包任务面板返回异常：${String(body.msg ?? body.message ?? '')}（code ${code}）`)
  const data = body.data ?? {}
  const tasks = Array.isArray(data.tasks) ? data.tasks : []
  const task = tasks.find((t) => t?.task_kind === 'daily_signin')
  if (!task) {
    const kinds = [...new Set(tasks.map((t) => t?.task_kind).filter(Boolean))]
    throw new DoubaoNoTaskError('这个豆包账号没有「每日签到」任务', { kinds, taskCount: tasks.length })
  }
  const c = task?.daily_checkin ?? {}
  return {
    checkedIn: c.checked_in_today === true,
    continuousDays: Number(c.continuous_days) || 0,
    rewardAmount: Number(c.reward?.reward_amount) || 0,
    totalAmount: Number(data.progress?.total_amount) || 0,
  }
}

/** 签到：先看今天签没签，没签才领 */
export async function doubaoCheckin(cookie, seed = cookie) {
  const st = await doubaoStatus(cookie, seed)
  if (st.checkedIn) return { state: 'already', status: st }
  const body = await post(apiUrl(CHECKIN_URL, seed), cookie, { scene: CAMPAIGN_GROUP })
  const code = Number(body.code)
  if (code === LOGIN_INVALID) throw new DoubaoAuthError('豆包登录已过期（Cookie 失效）')
  if (code === NO_ACTIVITY) {
    throw new DoubaoNoTaskError('豆包说这个账号今天没有可领的签到活动', { code })
  }
  if (code !== 0) throw new Error(`豆包签到失败：${String(body.msg ?? body.message ?? '')}（code ${code}）`)
  const d = body.data ?? {}
  if (d.idempotent === true) return { state: 'already', status: st }
  const credit = Number(d.reward_amount) || st.rewardAmount || undefined
  return { state: 'signed', credit, status: st }
}
