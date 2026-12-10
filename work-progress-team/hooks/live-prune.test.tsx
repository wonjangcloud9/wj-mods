import { describe, expect, test } from 'claude-code/testing'

import { HOUR, LIVE, ME, NOW, SESSIONS, START, live, world } from './testkit'

const state = (sessionId: string) => ({ sessionId, agents: [] })

describe('끝난 세션의 live 파일 정리', () => {
  test('끝난 세션의 한 시간 지난 파일만 지우고, 실행 중인 세션과 최근 파일은 남긴다', async ($, on) => {
    const seed = {
      [`${SESSIONS}/1.json`]: live('session-a', 'shy-quokka', false),
      [`${LIVE}/session-a.json`]: state('session-a'),
      [`${LIVE}/gone-old.json`]: state('gone-old'),
      [`${LIVE}/gone-new.json`]: state('gone-new'),
    }
    const mtimes = {
      [`${LIVE}/session-a.json`]: NOW - 5 * HOUR,
      [`${LIVE}/gone-old.json`]: NOW - 2 * HOUR,
      [`${LIVE}/gone-new.json`]: NOW - 10 * 60_000,
    }
    const files = world(on, seed, [], { mtimes })
    await $.session.start(START)
    expect(files.has(`${LIVE}/session-a.json`)).toBe(true)
    expect(files.has(`${LIVE}/gone-old.json`)).toBe(false)
    expect(files.has(`${LIVE}/gone-new.json`)).toBe(true)
    expect(files.has(`${LIVE}/${ME}.json`)).toBe(true)
  })

  test('세션 목록을 못 읽으면 아무것도 지우지 않는다', async ($, on) => {
    const files = world(on, { [`${LIVE}/gone-old.json`]: state('gone-old') }, [], {
      mtimes: { [`${LIVE}/gone-old.json`]: NOW - 2 * HOUR },
    })
    await $.session.start(START)
    expect(files.has(`${LIVE}/gone-old.json`)).toBe(true)
  })

  test('한 번에 50개까지만 지운다', async ($, on) => {
    const seed: Record<string, unknown> = { [`${SESSIONS}/1.json`]: live('session-a', 'shy-quokka', false) }
    const mtimes: Record<string, number> = {}
    for (let i = 0; i < 60; i++) {
      seed[`${LIVE}/gone-${i}.json`] = state(`gone-${i}`)
      mtimes[`${LIVE}/gone-${i}.json`] = NOW - 2 * HOUR
    }
    const files = world(on, seed, [], { mtimes })
    await $.session.start(START)
    const left = Array.from({ length: 60 }, (_, i) => `${LIVE}/gone-${i}.json`).filter(path => files.has(path))
    expect(left.length).toBe(10)
  })
})
