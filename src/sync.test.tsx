import { assert, mockHost, mount, mountWorker, test, type TestWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { SyncRequest, SyncStatus, Summary, Page } from './model'
import type { QueryOrca } from './remote'
import * as panel from './panel'
import { syncHandlers, transcript } from './sync'

const envs = ['server-a', 'server-b']
const source = '/srv/src',
  dest = '/srv/copy/project',
  work = 'r::' + source,
  targetWork = 'copy::' + dest
const summary: Summary = {
  hostId: 'runtime:server-a',
  remoteChat: { serverName: 'A', workspaceName: 'src', sourceHostId: 'local' },
  workspaceId: work,
  sessionId: 'old-chat',
  title: 'original',
  projectId: 'r',
  projectName: 'project',
  updatedAt: 1,
  agent: 'codex',
  branch: null
}
const input = { source: 'server-a', target: 'server-b', sourceSsh: 'a', targetSsh: 'b', session: 'row' }
const projectInput = { source: 'server-a', target: 'server-b', sourceSsh: 'a', targetSsh: 'b', project: 'r' }
const tick = () => new Promise((resolve) => setTimeout(resolve, 2))
async function finish(worker: TestWorker, request: SyncRequest) {
  let job = (await worker.request('sync.start', request)) as SyncStatus
  for (let i = 0; i < 100 && job.state === 'running'; i++) {
    await tick()
    job = (await worker.request('sync.status')) as SyncStatus
  }
  return job
}
function fixture() {
  const state = {
    launches: [] as string[][],
    commands: [] as string[][],
    prompts: [] as string[],
    verified: [] as string[],
    copies: 0,
    copiedHistory: '',
    failCheck: false,
    registerFail: false,
    launched: false,
    lost: false,
    operation: false,
    targetVisible: true,
    wrongOwner: false
  }
  const tree = (id: string, path: string, repo: string, env: string) => ({
    worktree: { id, path, repoId: repo, hostId: 'local', address: { environment: env, worktree: 'id:' + id } }
  })
  const present = (id: string, ws: string) => ({
    orcaSessionId: id,
    agent: 'codex',
    hostId: 'local',
    worktreeId: ws,
    kind: 'chat'
  })
  const query: QueryOrca = async (args) => {
    state.commands.push(args)
    const env = args[args.indexOf('--environment') + 1],
      op = args.slice(0, 2).join(' ')
    if (op === 'environment list') return { environments: envs.map((id) => ({ id, name: id })) }
    if (op === 'project setups')
      return {
        setups: [
          { repoId: 'r', path: source, kind: 'folder', hostId: 'local', setupState: 'ready' },
          { repoId: 'not-ready', path: '/no', kind: 'folder', hostId: 'local', setupState: 'error' },
          { repoId: 'ssh', path: '/ssh', kind: 'git', hostId: 'ssh:else', setupState: 'ready' }
        ]
      }
    if (op === 'worktree show')
      return args.includes('id:' + work) ? tree(work, source, 'r', env) : tree(targetWork, dest, 'copy', env)
    if (op === 'repo add') {
      if (state.registerFail) throw new Error('register failed')
      return { repo: { id: 'copy', path: dest, kind: 'folder' } }
    }
    if (op === 'agent show') {
      const id = args[2].replace(/^orca_session_id:/, '')
      return {
        orcaSessionId: id,
        kind: 'chat',
        places: [present(id, state.wrongOwner ? 'elsewhere' : id === 'old-chat' ? work : targetWork)]
      }
    }
    if (op === 'agent list')
      return { agents: state.launched && state.targetVisible ? [present('new-chat', targetWork)] : [] }
    if (op === 'agent read') {
      const id = args[2].slice('orca_session_id:'.length)
      return {
        orcaSessionId: id,
        kind: 'chat',
        agent: 'codex',
        limited: id === 'old-chat',
        entries: [{ kind: 'message', role: 'user', text: id === 'old-chat' ? 'earlier' : state.prompts[0] }]
      }
    }
    if (op === 'agent installed') return { agents: [{ id: 'codex' }] }
    if (op === 'agent launch') {
      state.launches.push(args)
      state.prompts.push(args[args.indexOf('--prompt') + 1])
      state.launched = true
      if (state.lost) throw Object.assign(new Error('lost acknowledgement'), state.operation ? { operationId: 'op-1' } : {})
      return {
        worktreeId: targetWork,
        outcome: { kind: 'structured', sessionId: 'new-chat' },
        prompt: { outcome: 'journaled' },
        operationId: 'op-1'
      }
    }
    throw new Error('Unexpected fixture call ' + op)
  }
  const mod = {
    default: (api: OrcaWorkerApi) =>
      syncHandlers(
        api,
        query,
        async () => ({ summary }),
        async (options) => {
          state.copies++
          state.copiedHistory = options.history
          assert.equal(options.from, 'a')
          assert.equal(options.to, 'b')
          assert.equal(options.path, source)
          return { kind: 'folder', path: dest, key: 'a'.repeat(64), reused: state.copies > 1 }
        },
        async (_, env, alias) => {
          state.verified.push(env + '=' + alias)
          if (state.failCheck) throw new Error('wrong SSH host')
        }
      )
  }
  return { state, mod }
}

test('lists real projects without sessions, binds both SSH endpoints and refuses an unpaired or mismatched host before copying', async () => {
  const { state, mod } = fixture()
  const host = mockHost()
  const w = await mountWorker(mod, { host })
  assert.deepEqual(await w.request('sync.projects', { source: 'server-a' }), {
    rows: [{ id: 'r', name: 'src', path: source, kind: 'folder' }],
    total: 1
  })
  state.failCheck = true
  assert.match((await finish(w, projectInput)).message, /wrong SSH host/)
  assert.equal(state.copies, 0)
  state.failCheck = false
  assert.equal((await finish(w, { ...projectInput, target: 'gone' })).state, 'failed')
  assert.equal(state.copies, 0)
  assert.equal((await finish(w, { ...projectInput, targetSsh: '-other' })).state, 'failed')
  assert.equal(state.copies, 0)
  state.registerFail = true
  const partial = await finish(w, projectInput)
  assert.equal(partial.state, 'failed')
  assert.equal(partial.path, dest)
  state.registerFail = false
  assert.equal((await finish(w, projectInput)).state, 'done')
  assert.equal(state.launches.length, 0)
  assert.deepEqual(state.verified.slice(-2), ['server-a=a', 'server-b=b'])
  const prefs = await w.request('sync.options')
  assert.equal(prefs.find((h) => h.id === 'server-a')?.target, 'server-b')
  await w.deactivate()
})

test('overlapping clicks and a lost chat acknowledgement recover the exact prompt after a worker restart with one launch', async () => {
  const { state, mod } = fixture(),
    host = mockHost()
  let w = await mountWorker(mod, { host })
  state.lost = true
  const [a, b] = await Promise.all([w.request('sync.start', input), w.request('sync.start', input)])
  assert.equal(a.id, b.id)
  let job = await w.request('sync.status')
  for (let i = 0; i < 100 && job?.state === 'running'; i++) {
    await tick()
    job = await w.request('sync.status')
  }
  assert.equal(job?.state, 'failed')
  assert.equal(job?.path, dest)
  assert.match(state.copiedHistory, /最近 100 条.*\n[\s\S]*earlier/)
  await w.deactivate()
  w = await mountWorker(mod, { host: mockHost({ storage: JSON.parse(JSON.stringify(host.data().storage)) }) })
  state.lost = false
  assert.equal((await finish(w, input)).chatId, 'new-chat')
  assert.equal((await finish(w, input)).chatId, 'new-chat')
  assert.equal(state.launches.length, 1)
  state.wrongOwner = true
  const n = state.copies
  assert.equal((await finish(w, input)).state, 'failed')
  assert.equal(state.copies, n)
  await w.deactivate()
})

test('replays a lost launch only with its operation ID and never starts a second chat on an ambiguous unconfirmed launch', async () => {
  for (const operation of [false, true]) {
    const { state, mod } = fixture()
    const w = await mountWorker(mod, { host: mockHost() })
    state.lost = true
    state.operation = operation
    state.targetVisible = false
    assert.equal((await finish(w, input)).state, 'failed')
    state.lost = false
    const j = await finish(w, input)
    if (operation) {
      assert.equal(j.chatId, 'new-chat')
      assert.deepEqual(state.launches[1], [...state.launches[0], '--retry-launch', 'op-1'])
    } else {
      assert.equal(j.state, 'failed')
      assert.match(j.message, /唯一确认/)
      assert.equal(state.launches.length, 1)
    }
    await w.deactivate()
  }
})

test('transcripts expose cutoffs and unfinished turns and reject the wrong session or empty content', () => {
  const read = {
    kind: 'terminal',
    agent: 'codex',
    orcaSessionId: 'id',
    state: 'working',
    limited: true,
    entries: [
      { kind: 'message', role: 'user', text: 'keep', truncated: true },
      { kind: 'tool', text: 'omit' }
    ]
  }
  const r = transcript(read, 'id', 'codex', 'terminal', 'local')
  assert.match(r.notice, /100.*截断.*进行中/)
  assert.match(r.history, /keep/)
  assert.ok(!r.history.includes('omit'))
  assert.throws(() => transcript(read, 'other', 'codex', 'terminal', 'local'))
  assert.throws(() => transcript({ ...read, entries: [] }, 'id', 'codex', 'terminal', 'local'))
})

test('panel offers a remembered one-click target and lets the user send a sessionless remote project back to the local machine', async () => {
  const calls: SyncRequest[] = []
  const page: Page = {
    rows: [
      {
        key: 'row',
        title: 'Example',
        agent: 'codex',
        hostId: 'local',
        projectId: 'r',
        projectName: 'Demo',
        branch: null,
        surface: null,
        state: 'history',
        canOrganize: true,
        canOpenWorkspace: true,
        action: 'resume',
        updatedAt: 1,
        alias: '',
        archived: false,
        pinned: false
      }
    ],
    notices: [],
    next: null
  }
  const config = [
    { id: 'local', name: '本机', ssh: '', target: 'server-a' },
    { id: 'server-a', name: 'A', ssh: 'a', target: 'local' }
  ]
  const start = async () =>
    mount(panel, {
      host: mockHost({
        requests: {
          'sessions.load': () => page,
          'sessions.remote': () => null,
          'sync.options': () => config,
          'sync.status': () => null,
          'sync.projects': ({ source }) => ({
            rows: [{ id: 'no-chats', name: 'Notes', path: '/notes/' + source, kind: 'folder' }],
            total: 1
          }),
          'sync.start': (input) => {
            calls.push(input)
            return { id: 'job', state: 'done', message: '已完成' }
          }
        }
      })
    })
  let view = await start()
  try {
    await view.press({ label: '整理「Example」' })
    await view.press({ text: '在「A」继续' })
    assert.deepEqual(calls[0], { session: 'row', source: 'local', target: 'server-a', sourceSsh: '', targetSsh: 'a' })
  } finally {
    await view.unmount()
  }
  view = await start()
  try {
    await view.press({ text: '同步项目…' })
    await view.select({ label: '来源机器' }, 'server-a')
    assert.equal(view.valueOf({ label: '目标机器' }), 'local')
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.errors, [])
    await view.select({ label: '来源项目' }, 'no-chats')
    await view.press({ text: '开始同步' })
    assert.deepEqual(calls[1], { project: 'no-chats', source: 'server-a', target: 'local', sourceSsh: 'a', targetSsh: '' })
  } finally {
    await view.unmount()
  }
})

test('a first session transfer shows the source, requires explicit submission and can retry the exact failed request after reopening', async () => {
  const row: Page['rows'][number] = {
    key: 'first',
    title: '首次交接',
    agent: 'codex',
    hostId: 'local',
    projectId: 'r',
    projectName: 'Demo',
    branch: null,
    surface: null,
    state: 'history',
    canOrganize: true,
    canOpenWorkspace: true,
    action: 'resume',
    updatedAt: 1,
    alias: '',
    archived: false,
    pinned: false
  }
  const calls: SyncRequest[] = [],
    config = [
      { id: 'local', name: '本机', ssh: '', target: '' },
      { id: 'server-a', name: '构建机', ssh: '', target: '' }
    ]
  let last: SyncStatus | null = null
  const start = () =>
    mount(panel, {
      host: mockHost({
        requests: {
          'sessions.load': () => ({ rows: [row], notices: [], next: null }),
          'sessions.remote': () => null,
          'sync.options': () => config,
          'sync.status': () => last,
          'sync.start': (req) => {
            calls.push(req)
            return (last = { id: 'failed', state: 'failed', message: '离线', retry: req })
          }
        }
      })
    })
  let view = await start()
  try {
    await view.press({ label: '整理「首次交接」' })
    await view.press({ text: '在服务器上继续…' })
    assert.equal(calls.length, 0)
    await view.type({ label: '目标 SSH 别名' }, 'builder')
    await view.press({ text: '同步并接续' })
    assert.deepEqual(calls[0], {
      source: 'local',
      target: 'server-a',
      sourceSsh: '',
      targetSsh: 'builder',
      session: 'first'
    })
  } finally {
    await view.unmount()
  }
  view = await start()
  try {
    await view.press({ text: '重试同步' })
    assert.deepEqual(calls[1], calls[0])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('a failed preference write still reports the confirmed chat, and an interrupted job retains its retry input', async () => {
  const { mod } = fixture()
  const host = mockHost({
    storage: { 'transfer.last.v1': { id: 'interrupted', state: 'running', message: 'copying', path: dest, retry: input } }
  })
  const worker = await mountWorker(
    {
      default(api: OrcaWorkerApi) {
        mod.default({
          ...api,
          storage: {
            ...api.storage,
            async set(key, value) {
              if (key.startsWith('transfer.host.')) throw new Error('storage unavailable')
              await api.storage.set(key, value)
            }
          }
        })
      }
    },
    { host }
  )
  const stopped = await worker.request('sync.status')
  assert.equal(stopped?.state, 'failed')
  assert.equal(stopped?.path, dest)
  assert.deepEqual(stopped?.retry, input)
  const finished = await finish(worker, input)
  assert.equal(finished.state, 'done')
  assert.equal(finished.chatId, 'new-chat')
  assert.equal(finished.warning, true)
  assert.match(finished.message, /未能记住/)
  await worker.deactivate()
})
