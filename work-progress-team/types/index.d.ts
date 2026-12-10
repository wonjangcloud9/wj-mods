// doneAt 은 그 단계를 처음 완료로 기록한 시각이다. 단계마다 걸린 시간을 여기서 계산한다.
export type Step = { title: string; isDone: boolean; evidence?: string; doneAt?: number }

export type WorkStatus = 'active' | 'paused' | 'done' | 'archived'

// 기한은 '2026-10-30' 이나 '2026-10-30 18:00' 처럼 사용자 시간대로 적은 글자다. 기한이 없다고 들었으면 '없음'이다.
// 남은 일에 기한이 없으면 업무 기한을 따른다.
export type Followup = { text: string; due?: string }

// 업무 하나가 파일 하나다. 여러 세션이 이어 쓰므로 마지막으로 기록한 세션만 남긴다.
export type Work = {
  id: string
  title: string
  steps: Step[]
  now?: string
  question?: string
  // 보류한 이유나 기다리는 조건. 예: 디자인 확정 뒤 구현
  waitingFor?: string
  // 업무 기한. 모르면 없다.
  due?: string
  // 완료한 뒤에도 이 업무 밖에서 해야 할 일. 예: push, 배포 확인
  followups?: Followup[]
  status: WorkStatus
  sessionId: string
  sessionName: string
  // 마지막으로 기록한 세션의 레포 경로. worktree 는 본 레포 경로로 묶는다. 예전 기록에는 없다.
  repo?: string
  // 서브에이전트가 기록했으면 그 서브에이전트 id. 메인 대화의 기록에는 없다.
  agentId?: string
  // 서브에이전트의 기록이면, 기록할 때 그 세션이 하던 메인 업무의 id. 끝난 뒤에도 부모 아래에 묶는다.
  parentId?: string
  // 서브에이전트가 기록을 닫지 않고 끝나 mod 가 대신 닫았으면 'agent-end'. 모델이 다시 기록하면 지운다.
  endedBy?: 'agent-end'
  createdAt: number
  updatedAt: number
  doneAt?: number
}

// cwd 는 엔진이 남긴 세션 작업 폴더, repo 는 그 폴더가 속한 레포 경로다.
export type LiveSession = { sessionId: string; name: string; isBusy: boolean; cwd?: string; repo?: string }

// 마지막으로 쓴 도구를 사람이 읽는 한 줄로 바꾼 것
export type Activity = { text: string; at: number }

export type LiveAgent = { id: string; description: string; activity?: Activity }

// 세션이 10초마다 ~/.claude/work-progress/live 에 남기는 상태. 다른 세션은 이 파일로만 안다.
export type SessionLive = { activity?: Activity; agents: LiveAgent[] }

// 부모 업무 아래 한 줄. 서브에이전트가 기록을 남겼으면 그 진행도를 붙인다.
// 끝난 서브에이전트의 줄에는 그 기록의 상태를 붙인다. done 이 아니면 기록을 닫지 않고 끝난 것이다.
export type ChildRow = {
  id: string
  title: string
  done?: number
  total?: number
  activity?: Activity
  status?: WorkStatus
  now?: string
  isAutoClosed?: boolean
}

// running: 세션이 일하는 중, yourTurn: 세션이 사용자 입력을 기다림, stalled: 세션이 없거나 다른 업무로 넘어감
// followUp: 완료했지만 남은 일이 있음, dormant: 멈춤이나 보류인 채 하루 넘게 기록이 없음
export type Phase = 'yourTurn' | 'running' | 'stalled' | 'paused' | 'followUp' | 'done' | 'dormant'

// children 은 도는 서브에이전트, finished 는 이 업무 아래 끝난 서브에이전트 기록
// paceMs 는 이 업무와 지난 업무 기록으로 본 단계 하나에 걸리는 시간이다. 기록이 모자라면 없다.
export type WorkRow = {
  work: Work
  phase: Phase
  children: ChildRow[]
  finished: ChildRow[]
  activity?: Activity
  paceMs?: number
}

// 나중에 할 일. 업무를 하다 나온, 이번에는 하지 않고 다른 날이나 다른 브랜치에서 할 일이다. 예: main 에서 React 19 로 올리기
// 업무의 남은 일과 달리 업무를 화면에 붙잡아 두지 않는다. 나온 업무의 제목을 같이 남겨 그 업무가 숨겨져도 출처가 보인다.
// topic 은 화면에서 일을 묶는 주제다. 예: 의존성 올리기. 없으면 나온 업무 제목으로 묶는다.
export type LaterStatus = 'open' | 'done' | 'dropped'
export type LaterItem = {
  id: string
  text: string
  topic?: string
  due?: string
  workId?: string
  workTitle?: string
  status: LaterStatus
  sessionName: string
  // 남긴 세션의 레포 경로. 예전 기록에는 없다.
  repo?: string
  createdAt: number
  updatedAt: number
}

// offsetMin 은 이 컴퓨터의 UTC 차이(분)다. 기한까지 남은 날을 셀 때 쓴다. later 는 아직 하지 않은 나중에 할 일이다.
// repo 는 이 세션의 레포 경로다. 패널은 레포마다 섹션을 나누고 이 레포를 맨 위에 둔다.
export type Board = {
  rows: WorkRow[]
  untracked: LiveSession[]
  later: LaterItem[]
  at: number
  offsetMin: number
  repo?: string
}

declare module 'claude-code' {
  interface PluginState {
    'work-progress-team': {
      board: Board | null
      expanded: string | null
      snapshot: string | null
      // 기록 안내를 붙인 대화의 세션 id. /clear 로 id 가 바뀌거나 compact 하면 다시 붙인다.
      guided: string | null
      live: string | null
      activity: Record<string, Activity> | null
      // 비슷한 진행 중 업무가 있다고 한 번 되물은 새 work_id. 같은 id 로 다시 보내면 새 업무로 받는다.
      asked: string[] | null
      // 완료 칸을 펼쳤는지. 없으면 접혀 있다.
      doneOpen: boolean | null
      // 끝난 세션의 live 파일과 오래된 완료 기록을 마지막으로 정리한 시각(ms).
      livePrunedAt: number | null
    }
  }
}
