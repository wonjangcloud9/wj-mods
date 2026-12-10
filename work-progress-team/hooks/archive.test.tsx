import { describe, expect, test } from 'claude-code/testing'

import { HOUR, LATER, ME, NOW, SESSIONS, START, TOOL, work, world } from './testkit'

const DAY = 24 * HOUR
const ARCHIVE = '/home/t/.claude/work-progress/archive'
const WORKS = '/home/t/.claude/work-progress/works'
const me = { [`${SESSIONS}/1.json`]: { sessionId: ME, name: 'crispy-mandu', status: 'idle' } }

const later = (id: string, status: 'open' | 'done' | 'dropped', updatedAt: number) => ({
  id,
  text: `할 일 ${id}`,
  status,
  sessionName: 'shy-quokka',
  createdAt: updatedAt - HOUR,
  updatedAt,
})

describe('오래된 완료 기록 보관', () => {
  test('7일 지난 완료 업무와 하루 지난 보관 업무만 달 폴더로 옮긴다', async ($, on) => {
    const seed = {
      ...me,
      [`${WORKS}/old.json`]: work('old', { status: 'done', doneAt: NOW - 8 * DAY }),
      [`${WORKS}/recent.json`]: work('recent', { status: 'done', doneAt: NOW - 6 * DAY }),
      [`${WORKS}/left.json`]: work('left', { status: 'done', doneAt: NOW - 30 * DAY, followups: [{ text: '배포' }] }),
      [`${WORKS}/stale.json`]: work('stale', { status: 'paused', updatedAt: NOW - 30 * DAY }),
      [`${WORKS}/hidden.json`]: work('hidden', { status: 'archived', updatedAt: NOW - 2 * DAY }),
    }
    const files = world(on, seed)
    await $.session.start(START)
    expect(files.has(`${WORKS}/old.json`)).toBe(false)
    expect(files.read(`${ARCHIVE}/works/2026-10/old.json`)?.id).toBe('old')
    expect(files.has(`${WORKS}/hidden.json`)).toBe(false)
    expect(files.has(`${ARCHIVE}/works/2026-10/hidden.json`)).toBe(true)
    for (const id of ['recent', 'left', 'stale']) expect(files.has(`${WORKS}/${id}.json`)).toBe(true)
  })

  test('나중에 할 일은 7일 지난 끝낸 일과 안 하기로 한 일만 옮기고 열린 일은 남긴다', async ($, on) => {
    const seed = {
      ...me,
      [`${LATER}/done.json`]: later('done', 'done', NOW - 8 * DAY),
      [`${LATER}/drop.json`]: later('drop', 'dropped', NOW - 8 * DAY),
      [`${LATER}/new.json`]: later('new', 'done', NOW - DAY),
      [`${LATER}/open.json`]: later('open', 'open', NOW - 60 * DAY),
    }
    const files = world(on, seed)
    await $.session.start(START)
    expect(files.has(`${ARCHIVE}/later/2026-10/done.json`)).toBe(true)
    expect(files.has(`${ARCHIVE}/later/2026-10/drop.json`)).toBe(true)
    expect(files.has(`${LATER}/new.json`)).toBe(true)
    expect(files.has(`${LATER}/open.json`)).toBe(true)
  })

  test('한 번에 50개까지만 옮긴다', async ($, on) => {
    const seed: Record<string, unknown> = { ...me }
    for (let i = 0; i < 60; i++) seed[`${WORKS}/w${i}.json`] = work(`w${i}`, { status: 'done', doneAt: NOW - 8 * DAY })
    const files = world(on, seed)
    await $.session.start(START)
    const left = Array.from({ length: 60 }, (_, i) => `${WORKS}/w${i}.json`).filter(path => files.has(path))
    expect(left.length).toBe(10)
  })

  test('보관함으로 옮긴 업무를 같은 id 로 다시 기록하면 처음 만든 시각을 이어 쓴다', async ($, on) => {
    const seed = {
      ...me,
      [`${ARCHIVE}/works/2026-09/again.json`]: work('again', { status: 'done', doneAt: NOW - 30 * DAY, createdAt: NOW - 31 * DAY }),
    }
    const files = world(on, seed)
    await $.session.start(START)
    await $.tool.call({ tool: TOOL, work_id: 'again', title: '다시 하는 일', steps: [{ title: '하나', done: false }] })
    expect(files.read(`${WORKS}/again.json`)).toMatchObject({ status: 'active', createdAt: NOW - 31 * DAY })
  })
})
