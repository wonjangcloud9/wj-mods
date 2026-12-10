import { mock } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentStatus, On } from 'claude-code'

import type { LiveAgent, LiveSession, Work } from '../types'

// 테스트 파일들이 함께 쓰는 준비물. 파일·세션·서브에이전트를 가짜로 꾸민다.
export const NOW = Date.parse('2026-10-16T03:00:00Z')
export const HOUR = 60 * 60_000
export const HOME = '/home/t'
export const WORKS = `${HOME}/.claude/work-progress/works`
export const SESSIONS = `${HOME}/.claude/sessions`
export const LIVE = `${HOME}/.claude/work-progress/live`
export const LATER = `${HOME}/.claude/work-progress/later`
export const ME = 'session-me'
export const TOOL = 'mcp__work-progress-team__report'
export const START = { cwd: '/tmp', surface: 'terminal' as const, isInteractive: true }
export const prompt = (text: string) => ({ text, wait: false, origin: { kind: 'composer' as const } })

export function work(id: string, patch: Partial<Work> = {}): Work {
  return {
    id,
    title: `업무 ${id}`,
    steps: [
      { title: '하나', isDone: true, evidence: 'abc123' },
      { title: '둘', isDone: false },
    ],
    status: 'active',
    sessionId: 'session-a',
    sessionName: 'shy-quokka',
    createdAt: NOW - 5 * HOUR,
    updatedAt: NOW - HOUR,
    ...patch,
  }
}

export const live = (sessionId: string, name: string, isBusy: boolean): LiveSession => ({ sessionId, name, isBusy })
export const agent = (id: string, description: string): LiveAgent => ({ id, description })

export type Spawned = { id: string; description: string; status: AgentStatus }

// host 의 now 는 지금 시각, offset 은 date +%z 가 내는 글자다. offset 이 null 이면 date 명령이 실패한다.
// mtimes 는 파일 경로별 마지막 수정 시각이다. 없으면 NOW 로 본다.
export type Host = { now?: number; offset?: string | null; mtimes?: Record<string, number> }

export function world(on: On, seed: Record<string, unknown> = {}, spawned: Spawned[] = [], host: Host = {}) {
  const files = new Map(Object.entries(seed).map(([path, value]) => [path, JSON.stringify(value)]))
  const offset = host.offset === undefined ? '+0900' : host.offset
  mock.clock(on, { now: host.now ?? NOW })
  mock.env(on, { HOME })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: ME }))
  on('process.run', () =>
    offset === null
      ? { deny: 'no date' }
      : { value: { exitCode: 0, stdout: `${offset}\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } },
  )
  on('agent.list', () => ({ value: spawned.map(agent => ({ ...agent, type: 'general-purpose' })) }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__work-progress-team__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: '요약', toolUses: [] }] }))
  // 바로 아래 파일과 폴더만 낸다. 더 깊은 경로는 첫 폴더 이름 하나로 묶는다.
  on('fs.list', (_, e) => {
    const prefix = `${e.path}/`
    const rests = [...files.keys()].filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length))
    const names = [...new Set(rests.map(rest => rest.split('/')[0] ?? rest))]
    return {
      value: names.map(name => ({
        name,
        kind: rests.includes(name) ? ('file' as const) : ('dir' as const),
        size: 1,
        mtimeMs: host.mtimes?.[`${prefix}${name}`] ?? NOW,
        isLink: false,
      })),
    }
  })
  on('fs.read', (_, e) => {
    const text = files.get(e.path)
    return text === undefined ? { deny: 'missing' } : { value: text }
  })
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.rename', (_, e) => {
    const text = files.get(e.from)
    if (text === undefined) return { deny: 'missing' }
    files.delete(e.from)
    files.set(e.to, text)
    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    files.delete(e.path)
    return { value: undefined }
  })
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
  return {
    read: (path: string) => JSON.parse(files.get(path) ?? 'null') as Work | null,
    raw: (path: string) => JSON.parse(files.get(path) ?? 'null') as unknown,
    has: (path: string) => files.has(path),
  }
}


export function mountPane($: Engine, bodyColumns = 100, surface: 'terminal' | 'desktop' = 'terminal') {
  return $.ui.mount({
    plugin: 'work-progress-team',
    surface,
    component: 'Pane',
    requestId: 'work-progress',
    props: { title: '업무 진행도', isFocused: true, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
  })
}
