import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { LaterItem, LaterStatus, Work } from '../types'

import { archiveOld, pruneLive, readLater, readLive, readSessions, readWork, readWorks, writeLater, writeLive, writeWork } from './files'
import { LATER_TOOL_DESCRIPTION, LATER_TOOL_NAME, LATER_TOOL_SCHEMA, laterFromArgs, newLater, openLater, readLaterInput } from './later'
import {
  TOOL_DESCRIPTION,
  TOOL_NAME,
  TOOL_SCHEMA,
  MAIN_LOOP,
  closeOnAgentEnd,
  closingNote,
  describeCall,
  guideText,
  liveState,
  parentsBySession,
  progressOf,
  pruneNotes,
  runningIds,
  sameBoard,
  toBoard,
  toReport,
  unclosedChildren,
} from './model'
import { onlyRepo, repoOf, withRepos } from './repo'
import { laterRow, reportRow } from './row'
import { similarNote, similarOpenWorks } from './similar'
import { SUMMARY_ARGS, dailySummary } from './summary'
import { readOffsetMin } from './timezone'
import { densityOf, drawPane, drawSummary } from './view'

const board = atom({ plugin: 'work-progress-team', key: 'board' } as const, null)
const expanded = atom({ plugin: 'work-progress-team', key: 'expanded' } as const, null)
const snapshot = atom({ plugin: 'work-progress-team', key: 'snapshot' } as const, null)
const guided = atom({ plugin: 'work-progress-team', key: 'guided' } as const, null)
const published = atom({ plugin: 'work-progress-team', key: 'live' } as const, null)
const notes = atom({ plugin: 'work-progress-team', key: 'activity' } as const, null)
const asked = atom({ plugin: 'work-progress-team', key: 'asked' } as const, null)
const doneOpen = atom({ plugin: 'work-progress-team', key: 'doneOpen' } as const, null)
const pruned = atom({ plugin: 'work-progress-team', key: 'livePrunedAt' } as const, null)

const PANE = 'work-progress'
const PANE_TITLE = '업무 진행도'
const COMMAND = 'progress'
const TOOL = 'mcp__work-progress-team__report'
// 이 도구 이름은 mod 를 처음 불러오기 전에는 엔진 타입 목록에 없어서 정규식으로 맞춘다.
const LATER_TOOL = new RegExp(`^mcp__work-progress-team__${LATER_TOOL_NAME}$`)
const REFRESH_MS = 10_000
const CLOCK_STEP_MS = 60_000
const PRUNE_MS = 60_000

function isRecordTool(tool: string): boolean {
  return tool === TOOL || LATER_TOOL.test(tool)
}

function rowOf(tool: string, input: unknown): string | undefined {
  if (tool === TOOL) return reportRow(input)
  if (LATER_TOOL.test(tool)) return laterRow(input)
  return undefined
}

// 기한까지 남은 날을 셀 때 쓰는 이 컴퓨터의 UTC 차이(분). 다시 불러올 때도 session.start 가 다시 읽는다.
let offsetMin = 0

// 이 세션의 레포 경로. 패널은 이 레포 섹션을 맨 위에 두고, 세션 시작 안내는 이 레포의 업무만 싣는다.
let repo: string | undefined

// 다른 세션은 이 세션의 서브에이전트와 도구 사용을 볼 수 없으므로, 바뀔 때마다 파일로 알린다.
async function publishLive($: EngineInterface): Promise<void> {
  const [list, seen] = await Promise.all([$.agent.list(), read($, notes)])
  const live = liveState(list, seen ?? {})
  await update($, notes, prev => (prev ? pruneNotes(prev, live) : prev))
  const text = JSON.stringify(live)
  if ((await read($, published)) === text) return
  await writeLive($, await $.session.id(), live)
  await update($, published, () => text)
}

async function noteActivity($: EngineInterface, call: Record<string, unknown>): Promise<void> {
  const line = describeCall(call)
  if (!line) return
  const loop = typeof call.agentId === 'string' ? call.agentId : MAIN_LOOP
  const at = await $.clock.now()
  await update($, notes, prev => ({ ...prev, [loop]: { text: line, at } }))
}

// 쌓이는 기록 정리는 1분에 한 번만 한다. 끝난 세션의 live 파일은 지우고, 오래된 완료 기록은 보관함으로 옮긴다.
// 세션 목록을 못 읽었으면 실행 중인 세션의 live 파일까지 지울 수 있어 live 정리만 건너뛴다.
async function housekeep($: EngineInterface, ids: Set<string>, works: Work[], later: LaterItem[], now: number): Promise<void> {
  const last = await read($, pruned)
  if (last !== null && now - last < PRUNE_MS) return
  await update($, pruned, () => now)
  if (ids.size > 0) await pruneLive($, new Set([...ids, await $.session.id()]), now).catch(() => 0)
  await archiveOld($, works, later, now).catch(() => 0)
}

// 다른 세션의 기록은 파일로만 들어오므로 주기적으로 다시 읽는다. 내용이 같으면 시각이 1분 넘게 흘렀을 때만 다시 그린다.
async function refresh($: EngineInterface): Promise<void> {
  await publishLive($).catch(() => undefined)
  const sessions = await readSessions($).then(sessions => withRepos($, sessions))
  const ids = new Set(sessions.map(session => session.sessionId))
  const [works, live, later, now] = await Promise.all([readWorks($), readLive($, ids), readLater($), $.clock.now()])
  await housekeep($, ids, works, later, now).catch(() => undefined)
  const next = { ...toBoard(works, sessions, now, live, offsetMin, later), ...(repo ? { repo } : {}) }
  await update($, board, prev => (prev && sameBoard(prev, next) && now - prev.at < CLOCK_STEP_MS ? prev : next))
}

async function sessionName($: EngineInterface, id: string): Promise<string> {
  const live = (await readSessions($)).find(s => s.sessionId === id)
  return live?.name ?? id.slice(0, 8)
}

// 메인 대화가 업무를 기록할 때, 그 아래 서브에이전트가 닫지 않고 끝난 기록을 알려 준다.
async function leftOpen($: EngineInterface, parentId: string): Promise<string[]> {
  const running = runningIds(await $.agent.list())
  return closingNote(unclosedChildren(await readWorks($), parentId, running))
}

// 새 업무를 처음 기록할 때 비슷한 진행 중 업무가 있으면 한 번만 되묻는다. 같은 work_id 로 다시 보내면 새 업무로 받는다.
async function similarToAsk($: EngineInterface, work: Work): Promise<Work[]> {
  const similar = similarOpenWorks(work.title, work.repo, await readWorks($))
  if (similar.length === 0) return []
  let isFirst = false
  await update($, asked, prev => {
    isFirst = !prev?.includes(work.id)
    return isFirst ? [...(prev ?? []), work.id] : prev
  })
  return isFirst ? similar : []
}

async function archive($: EngineInterface, id: string): Promise<void> {
  const work = await readWork($, id)
  if (!work) return
  await writeWork($, { ...work, status: 'archived', updatedAt: await $.clock.now() })
  await update($, expanded, () => null)
  await refresh($)
}

// 나중에 할 일 id. 여러 세션이 함께 쓰므로 무작위 글자로 겹치지 않게 한다.
function laterId(): string {
  return `later-${crypto.randomUUID().slice(0, 8)}`
}

async function closeLater($: EngineInterface, id: string, status: Exclude<LaterStatus, 'open'>): Promise<void> {
  const item = (await readLater($)).find(entry => entry.id === id)
  if (!item) return
  await writeLater($, { ...item, status, updatedAt: await $.clock.now() })
  await refresh($)
}

async function addLaterByUser($: EngineInterface, said: Pick<LaterItem, 'text' | 'topic'>): Promise<void> {
  const sessionId = await $.session.id()
  const by = { sessionName: await sessionName($, sessionId), repo, at: await $.clock.now() }
  await writeLater($, newLater(said.text, by, laterId(), said.topic ? { topic: said.topic } : {}))
  await refresh($)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.tool.register({ name: TOOL_NAME, description: TOOL_DESCRIPTION, inputSchema: TOOL_SCHEMA, isDeferred: false })
    await $.tool.register({
      name: LATER_TOOL_NAME,
      description: LATER_TOOL_DESCRIPTION,
      inputSchema: LATER_TOOL_SCHEMA,
      isDeferred: false,
    })
    await $.command.register({
      name: COMMAND,
      description:
        '모든 세션의 업무 진행도를 패널로 연다. /progress 요약 은 최근 24시간 업무를 글로 정리하고, /progress 나중 <할 일> 은 나중에 할 일을 남긴다',
    })
    offsetMin = await readOffsetMin($)
    repo = await $.session
      .cwd()
      .then(cwd => repoOf($, cwd))
      .catch(() => undefined)
    await refresh($)
    // hot reload 때도 session.start 가 다시 오지만 이미 만든 안내는 그대로 둔다.
    const current = await read($, board)
    await update($, snapshot, prev => prev ?? guideText(onlyRepo(current)))
    $.clock.every(REFRESH_MS, () => void refresh($))
    return result
  })

  on('tool.call', { tool: TOOL }, async ($, e) => {
    const sessionId = await $.session.id()
    const at = await $.clock.now()
    const input = e as Record<string, unknown>
    const id = typeof input.work_id === 'string' ? input.work_id : ''
    const previous = id ? await readWork($, id.trim().toLowerCase()) : null
    const agentId = typeof input.agentId === 'string' ? input.agentId : undefined
    const parentId = agentId ? parentsBySession(await readWorks($)).get(sessionId)?.id : undefined
    const by = { sessionId, sessionName: await sessionName($, sessionId), repo, agentId, parentId, at }
    const report = toReport(input, previous, by)
    if ('error' in report) return { deny: report.error }
    // 서브에이전트는 맡은 일만 새 work_id 로 기록하므로 견주지 않는다.
    const similar = previous || agentId ? [] : await similarToAsk($, report.work)
    if (similar.length > 0) return { deny: similarNote(similar, at) }

    await writeWork($, report.work)
    await refresh($)
    const { done, total } = progressOf(report.work)
    const children = agentId ? [] : await leftOpen($, report.work.id).catch(() => [])
    const lines = [`기록함: ${report.work.title} ${done}/${total} (${report.work.status})`, ...report.notes, ...children]
    return { result: lines.join('\n') }
  }).catch(() => ({ deny: '진행 기록을 저장하지 못했어요. 작업은 그대로 이어 가세요.' }))

  on('tool.call', { tool: LATER_TOOL }, async ($, e) => {
    const input = e as Record<string, unknown>
    const sessionId = await $.session.id()
    const [works, later, at, name] = await Promise.all([readWorks($), readLater($), $.clock.now(), sessionName($, sessionId)])
    const change = readLaterInput(input, {
      works: new Map(works.map(work => [work.id, work.title])),
      open: new Map(openLater(later).map(item => [item.id, item])),
      by: { sessionName: name, repo, at },
      newId: laterId,
    })
    if ('error' in change) return { deny: change.error }
    await Promise.all([...change.add, ...change.close].map(item => writeLater($, item)))
    await refresh($)
    return { result: change.notes.join('\n') }
  }).catch(() => ({ deny: '나중에 할 일을 저장하지 못했어요. 작업은 그대로 이어 가세요.' }))

  // 서브에이전트가 자기 기록을 닫지 않고 끝나면 대신 닫는다. 실패해도 턴 끝은 그대로 흘려보낸다.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    const { agentId } = e
    if (agentId === undefined) return result
    try {
      const at = await $.clock.now()
      const closed = closeOnAgentEnd(await readWorks($), { agentId, reason: e.reason, answer: e.answer, at })
      if (closed.length === 0) return result
      await Promise.all(closed.map(work => writeWork($, work)))
      await refresh($)
    } catch {
      // 기록을 못 닫아도 패널에 "닫지 않고 끝남"으로 남으니 그대로 둔다.
    }
    return result
  })

  // 모든 도구 호출을 지켜보되 막지 않는다. 기록에 실패해도 도구는 그대로 돈다.
  on('tool.call', async ($, e, next) => {
    await noteActivity($, e as Record<string, unknown>).catch(() => undefined)
    return next(e)
  })

  // Team·Enterprise 조직 계정에서는 기본 보안 플러그인(cc-plugin-sec-default)이 prompt.compose 를 사용자 mod 에 넘기지 않는다.
  // 그래서 기록 안내를 시스템 프롬프트 대신 대화의 첫 프롬프트 옆 context 로 한 번 붙인다. 대화에 남으므로 턴마다 붙이지 않는다.
  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta) return next(e)
    const sessionId = await $.session.id()
    // 알림 두 개가 거의 같이 들어오면 둘 다 안 붙였다고 읽을 수 있어서, 붙이기 전에 먼저 표시한다.
    let isFirst = false
    await update($, guided, prev => {
      isFirst = prev !== sessionId
      return sessionId
    })
    if (!isFirst) return next(e)
    const text = (await read($, snapshot)) ?? guideText(onlyRepo(await read($, board)))
    const result = await next({ ...e, context: [...(e.context ?? []), text] })
    // 프롬프트가 들어가지 못했으면 다음 프롬프트에 다시 붙인다.
    if (result.drop !== undefined) await update($, guided, prev => (prev === sessionId ? null : prev))
    return result
  })

  // compact 하면 첫 프롬프트에 붙인 안내가 요약에 묻히므로, 다음 프롬프트에 그때 목록으로 다시 붙인다.
  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined || e.trigger === 'precompute' || result.skip !== undefined) return result
    const fresh = guideText(onlyRepo(await read($, board)))
    await update($, snapshot, () => fresh)
    await update($, guided, () => null)
    return result
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    if (SUMMARY_ARGS.includes(e.args.trim().toLowerCase())) {
      return { text: dailySummary(await readWorks($), await $.clock.now(), offsetMin, await readLater($)) }
    }
    const later = laterFromArgs(e.args)
    if (later) {
      await addLaterByUser($, later)
      return { text: `나중에 할 일로 남겼어요: ${later.topic ? `[${later.topic}] ` : ''}${later.text}` }
    }
    await refresh($)
    const opened = await $.ui.open({ id: PANE, title: PANE_TITLE })
    return { text: opened.isPlaced ? '업무 진행도 패널을 열었어요.' : `패널을 열지 못했어요: ${opened.reason}` }
  }).catch(() => ({ text: '업무 진행도 패널을 열지 못했어요.' }))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const [current, open, isDoneOpen] = await Promise.all([read($, board), read($, expanded), read($, doneOpen)])
    return drawPane(els, current, open, isDoneOpen === true, e.props.bodyColumns, {
      onToggleDone: () => void update($, doneOpen, prev => !prev),
      onToggle: id => void update($, expanded, prev => (prev === id ? null : id)),
      onExpand: key => void update($, expanded, () => key),
      onArchive: id => void archive($, id),
      onCloseLater: (id, status) => void closeLater($, id, status),
    })
  })

  // 기록 도구 호출은 한 줄로 그린다. ctrl+o 로 펼치면 보낸 값과 결과를 그대로 보여 준다.
  on('ui.render', { component: 'ToolUse' }, ($, e, next) => {
    const row = rowOf(e.props.tool, e.props.input)
    if (row === undefined || e.props.isExpanded) return next(e)
    const { Text } = $.ui.resolve(e)
    // 도는 동안은 흐리게, 끝나면 성공과 실패 색으로 점을 찍는다.
    const dot = e.props.isRunning
      ? { dimColor: true }
      : { color: e.props.isErrored || e.props.isInterrupted ? 'error' : 'success' }
    return (
      <Text wrap="truncate-end">
        <Text {...dot}>●</Text> {row}
      </Text>
    )
  })

  // 결과 글은 모델이 읽는 안내라서 줄에서는 숨기고, 실패했을 때만 그대로 보여 준다.
  on('ui.render', { component: 'ToolResult' }, ($, e, next) => {
    if (!isRecordTool(e.props.tool) || e.props.isExpanded || e.props.isErrored) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    if (e.props.hasSurvey) return below
    const current = await read($, board)
    if (!current || (current.rows.length === 0 && current.untracked.length === 0 && current.later.length === 0)) return below

    const els = $.ui.resolve(e)
    const { Box } = els
    return (
      <Box flexDirection="column">
        {drawSummary(els, current, densityOf(e.props.bodyColumns), true)}
        {below}
      </Box>
    )
  })
}
