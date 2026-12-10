import type { EngineInterface } from 'claude-code'

import type { LaterItem, LiveSession, SessionLive, Work } from '../types'
import { toLater } from './later'
import { toLiveSession, toSessionLive, toWork } from './model'

type Dirs = { works: string; sessions: string; live: string; later: string; archive: string }

// 업무 기록은 세션마다 다른 mod 인스턴스가 함께 쓰므로 $.store 대신 업무별 파일로 나눈다.
async function dirs($: EngineInterface): Promise<Dirs> {
  const home = (await $.env.get('HOME')) ?? ''
  return {
    works: `${home}/.claude/work-progress/works`,
    sessions: `${home}/.claude/sessions`,
    live: `${home}/.claude/work-progress/live`,
    later: `${home}/.claude/work-progress/later`,
    archive: `${home}/.claude/work-progress/archive`,
  }
}

async function readJsonFiles($: EngineInterface, dir: string): Promise<unknown[]> {
  const entries = await $.fs.list(dir).catch(() => [])
  const files = entries.filter(entry => entry.kind === 'file' && entry.name.endsWith('.json'))
  const values = await Promise.all(
    files.map(entry =>
      $.fs
        .read(`${dir}/${entry.name}`)
        .then(raw => JSON.parse(raw) as unknown)
        .catch(() => null),
    ),
  )
  return values
}

export async function readWorks($: EngineInterface): Promise<Work[]> {
  const values = await readJsonFiles($, (await dirs($)).works)
  return values.flatMap(value => toWork(value) ?? [])
}

// 보관함으로 옮긴 업무를 같은 id 로 다시 기록하면 이어 쓸 수 있게, 없으면 보관함의 달 폴더도 찾는다.
export async function readWork($: EngineInterface, id: string): Promise<Work | null> {
  const { works, archive } = await dirs($)
  const months = await $.fs.list(`${archive}/works`).catch(() => [])
  const paths = [
    `${works}/${id}.json`,
    ...months
      .filter(entry => entry.kind === 'dir')
      .map(entry => entry.name)
      .sort()
      .reverse()
      .map(month => `${archive}/works/${month}/${id}.json`),
  ]
  for (const path of paths) {
    const raw = await $.fs.read(path).catch(() => null)
    if (raw === null) continue
    try {
      const work = toWork(JSON.parse(raw))
      if (work) return work
    } catch {
      continue
    }
  }
  return null
}

export async function writeWork($: EngineInterface, work: Work): Promise<void> {
  await $.fs.write(`${(await dirs($)).works}/${work.id}.json`, `${JSON.stringify(work, null, 2)}\n`)
}

export async function readSessions($: EngineInterface): Promise<LiveSession[]> {
  const values = await readJsonFiles($, (await dirs($)).sessions)
  return values.flatMap(value => toLiveSession(value) ?? [])
}

// 패널은 실행 중인 세션의 상태만 쓰므로, 폴더 전체 대신 그 세션들의 파일만 읽는다.
export async function readLive($: EngineInterface, ids: Iterable<string>): Promise<Map<string, SessionLive>> {
  const dir = (await dirs($)).live
  const values = await Promise.all(
    [...ids].map(id =>
      $.fs
        .read(`${dir}/${id}.json`)
        .then(raw => JSON.parse(raw) as unknown)
        .catch(() => null),
    ),
  )
  return new Map(values.flatMap(value => toSessionLive(value) ?? []).map(({ sessionId, live }) => [sessionId, live]))
}

// 끝난 세션의 live 파일은 아무도 읽지 않는데 지우는 곳이 없어 쌓였다(12-10 기준 1,172개).
// 실행 중인 세션이 아니고 한 시간 넘게 안 바뀐 파일만, 한 번에 50개까지 지운다.
export const LIVE_STALE_MS = 60 * 60_000
export const LIVE_PRUNE_BATCH = 50

export async function pruneLive($: EngineInterface, keep: Set<string>, now: number): Promise<number> {
  const dir = (await dirs($)).live
  const entries = await $.fs.list(dir).catch(() => [])
  const stale = entries
    .filter(
      entry =>
        entry.kind === 'file' &&
        entry.name.endsWith('.json') &&
        !keep.has(entry.name.slice(0, -'.json'.length)) &&
        now - entry.mtimeMs > LIVE_STALE_MS,
    )
    .slice(0, LIVE_PRUNE_BATCH)
  await Promise.all(stale.map(entry => $.fs.remove(`${dir}/${entry.name}`).catch(() => undefined)))
  return stale.length
}

// 끝난 업무와 나중에 할 일도 지우는 곳이 없어 세션마다 10초마다 전부 읽었다(12-10 기준 609개, 357개).
// 진행판·요약·예상 시간에 더는 쓰지 않는 기록만 archive/<works|later>/<연-월>/<id>.json 으로 옮긴다.
// 파일 하나씩 rename 하므로 여러 세션이 함께 옮겨도 겹쳐 쓰지 않는다. 먼저 옮긴 세션 뒤의 rename 은 실패하고 넘어간다.
export const ARCHIVE_AFTER_MS = 7 * 24 * 60 * 60_000
export const ARCHIVED_AFTER_MS = 24 * 60 * 60_000
export const ARCHIVE_BATCH = 50

// 남은 일이 있는 완료 업무와 진행 중·보류 업무는 그대로 둔다.
export function isWorkArchivable(work: Work, now: number): boolean {
  if (work.status === 'archived') return now - work.updatedAt > ARCHIVED_AFTER_MS
  if (work.status !== 'done' || work.followups) return false
  return now - (work.doneAt ?? work.updatedAt) > ARCHIVE_AFTER_MS
}

export function isLaterArchivable(item: LaterItem, now: number): boolean {
  return item.status !== 'open' && now - item.updatedAt > ARCHIVE_AFTER_MS
}

function monthOf(at: number): string {
  return new Date(at).toISOString().slice(0, 7)
}

export async function archiveOld($: EngineInterface, works: Work[], later: LaterItem[], now: number): Promise<number> {
  const d = await dirs($)
  const moves = [
    ...works
      .filter(work => isWorkArchivable(work, now))
      .map(work => ({ from: `${d.works}/${work.id}.json`, to: `${d.archive}/works/${monthOf(work.doneAt ?? work.updatedAt)}/${work.id}.json` })),
    ...later
      .filter(item => isLaterArchivable(item, now))
      .map(item => ({ from: `${d.later}/${item.id}.json`, to: `${d.archive}/later/${monthOf(item.updatedAt)}/${item.id}.json` })),
  ].slice(0, ARCHIVE_BATCH)
  const moved = await Promise.all(moves.map(move => $.fs.rename(move.from, move.to).then(() => 1, () => 0)))
  return moved.reduce<number>((sum, n) => sum + n, 0)
}

export async function writeLive($: EngineInterface, sessionId: string, live: SessionLive): Promise<void> {
  await $.fs.write(`${(await dirs($)).live}/${sessionId}.json`, `${JSON.stringify({ sessionId, ...live }, null, 2)}\n`)
}

// 나중에 할 일도 여러 세션이 함께 쓰므로 일마다 파일 하나로 나눈다.
export async function readLater($: EngineInterface): Promise<LaterItem[]> {
  const values = await readJsonFiles($, (await dirs($)).later)
  return values.flatMap(value => toLater(value) ?? [])
}

export async function writeLater($: EngineInterface, item: LaterItem): Promise<void> {
  await $.fs.write(`${(await dirs($)).later}/${item.id}.json`, `${JSON.stringify(item, null, 2)}\n`)
}
