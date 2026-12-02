import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  readlink,
  rm,
  symlink,
  writeFile,
  chmod,
  stat,
  unlink
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { copyProject, validAlias } from './sync-transport.mjs'
import { fileHelper } from './sync-files.mjs'

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'orca-sync-test-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, "有 空格 '$ 项目"),
    base = join(root, 'target')
  await mkdir(source)
  const copy = (path = source, history = '', dest = base, kind = 'folder') =>
    copyProject({
      from: null,
      to: null,
      path,
      kind,
      origin: 'fixture',
      history,
      signal: AbortSignal.timeout(30000),
      base: dest
    })
  return { root, source, base, copy }
}
const git = (cwd, ...args) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'user.name=Orca QA',
      '-c',
      'user.email=qa@localhost',
      ...args
    ],
    { cwd, encoding: 'utf8' }
  )

test('folder copies preserve bytes, empty directories, file modes and links, repeat concurrently and retain every hop', async (t) => {
  const { root, source, copy } = await fixture(t)
  const bytes = Buffer.from([0, 255, 3])
  await mkdir(join(source, 'empty'))
  await writeFile(join(source, '.file'), bytes)
  await chmod(join(source, '.file'), 0o751)
  await symlink('.file', join(source, 'link'))
  await writeFile(join(source, 'conversation.md'), 'user file')
  const [a, b] = await Promise.all([copy(source, '\nfirst turn\n'), copy(source, '\nfirst turn\n')])
  assert.equal(a.path, b.path)
  assert.notEqual(a.reused, b.reused)
  assert.deepEqual(await readFile(join(a.path, '.file')), bytes)
  assert.equal((await stat(join(a.path, '.file'))).mode & 0o777, 0o751)
  assert.equal(await readlink(join(a.path, 'link')), '.file')
  assert.deepEqual(await readdir(join(a.path, 'empty')), [])
  await writeFile(join(a.path, '.file'), 'independent')
  assert.equal((await copy(source, '\nfirst turn\n')).reused, true)
  assert.equal(await readFile(join(a.path, '.file'), 'utf8'), 'independent')
  const c = await copy(a.path, '\nsecond turn\n', join(root, 'returned'))
  assert.match(await readFile(join(c.path, '.orca-handoff', 'conversation.md'), 'utf8'), /first turn\n\nsecond turn/)
  assert.equal(await readFile(join(c.path, 'conversation.md'), 'utf8'), 'user file')
  await writeFile(join(source, '.file'), 'new source')
  assert.notEqual((await copy(source, '\nfirst turn\n')).path, a.path)
})

test('linked Git worktree keeps HEAD, staged-only blobs, unstaged deletions, intent-to-add and nonignored files', async (t) => {
  const { root, source, copy } = await fixture(t)
  git(source, 'init', '-q', '-b', 'main')
  await writeFile(join(source, 'tracked'), 'base')
  await writeFile(join(source, 'deleted'), 'remove me')
  await writeFile(join(source, '.gitignore'), 'ignored\n')
  git(source, 'add', '.')
  git(source, 'commit', '-qm', 'base')
  const tree = join(root, 'worktree')
  git(source, 'worktree', 'add', '--quiet', '-b', 'feature', tree)
  await writeFile(join(tree, 'tracked'), 'staged-only value')
  git(tree, 'add', 'tracked')
  await writeFile(join(tree, 'tracked'), 'working')
  await unlink(join(tree, 'deleted'))
  await writeFile(join(tree, 'untracked'), 'untracked')
  await writeFile(join(tree, 'ignored'), 'ignored')
  await writeFile(join(tree, 'intent'), 'intent')
  git(tree, 'add', '-N', 'intent')
  const before = git(tree, 'status', '--porcelain=v1', '-z'),
    target = await copy(tree, '', undefined, 'git')
  assert.equal(git(target.path, 'status', '--porcelain=v1', '-z'), before)
  assert.equal(git(target.path, 'show', ':tracked'), 'staged-only value')
  assert.equal(git(target.path, 'rev-parse', 'HEAD'), git(tree, 'rev-parse', 'HEAD'))
  assert.equal(git(target.path, 'branch', '--show-current').trim(), 'feature')
  await assert.rejects(stat(join(target.path, 'ignored')), { code: 'ENOENT' })
  assert.equal(git(target.path, 'rev-parse', '--git-common-dir').trim(), '.git')
  git(tree, 'switch', '--quiet', '--detach')
  const detached = await copy(tree, '', undefined, 'git')
  assert.equal(git(detached.path, 'branch', '--show-current'), '')
})

test('unborn Git repo and its ignored handoff history return without exposing .git configuration', async (t) => {
  const { root, source, copy } = await fixture(t)
  git(source, 'init', '-q', '-b', 'draft')
  git(source, 'config', 'test.private', 'fixture')
  await writeFile(join(source, '.gitignore'), '.orca-handoff/\n')
  const a = await copy(source, '\nold\n', undefined, 'git')
  const b = await copy(a.path, '\nnew\n', join(root, 'other'), 'git')
  assert.match(await readFile(join(b.path, '.orca-handoff', 'conversation.md'), 'utf8'), /old\n\nnew/)
  assert.equal(git(b.path, 'branch', '--show-current').trim(), 'draft')
  assert.doesNotMatch(await readFile(join(b.path, '.git/config'), 'utf8'), /fixture/)
})

test('unsafe history links, unrelated history, nested repositories, corrupt bytes and invalid SSH aliases fail before publication', async (t) => {
  const { root, source, base, copy } = await fixture(t)
  const outside = join(root, 'outside')
  await mkdir(outside)
  await symlink(outside, join(source, '.orca-handoff'))
  await assert.rejects(copy(source, 'history'), /符号链接/)
  assert.deepEqual(await readdir(outside), [])
  assert.deepEqual(await readdir(base), [])
  await unlink(join(source, '.orca-handoff'))
  await mkdir(join(source, '.orca-handoff'))
  await writeFile(join(source, '.orca-handoff/conversation.md'), 'mine')
  await assert.rejects(copy(source, 'history'), /同名/)
  assert.equal(await readFile(join(source, '.orca-handoff/conversation.md'), 'utf8'), 'mine')
  await mkdir(join(source, 'nested'))
  git(join(source, 'nested'), 'init', '-q')
  await assert.rejects(copy(), /路径|仓库/)
  const broken = spawnSync('python3', ['-I', '-c', fileHelper, 'install', base, 'origin', 'name', '0'.repeat(64)], {
    input: 'broken'
  })
  assert.notEqual(broken.status, 0)
  assert.match(broken.stderr.toString(), /校验失败/)
  assert.deepEqual(await readdir(base), [])
  for (const bad of ['-oProxyCommand=ls', 'bad name', 'name\ncommand', 'dev;id', 'ssh://host'])
    assert.equal(validAlias(bad), false)
  assert.equal(validAlias('user@my-host'), true)
})

test('archives with path traversal or a symlink parent are refused before the first external write', async (t) => {
  const { root, base } = await fixture(t)
  const outside = join(root, 'outside')
  await mkdir(outside)
  for (const name of ['../escaped', '.Git/config', 'link/escaped']) {
    const zip = execFileSync('python3', [
      '-c',
      `import hashlib,json,sys,zipfile
z=zipfile.ZipFile(sys.stdout.buffer,'w'); h=hashlib.sha256(b'').hexdigest(); rows=[dict(name='link',mode=448,type='link',target=sys.argv[2]),dict(name=sys.argv[1],mode=384,type='file',hash=h)]; z.writestr('manifest',json.dumps(dict(files=rows,git=None,delta=h)));z.writestr('1','');z.writestr('delta','');z.close()`,
      name,
      outside
    ])
    const r = spawnSync(
      'python3',
      ['-I', '-c', fileHelper, 'install', base, 'origin', 'project', createHash('sha256').update(zip).digest('hex')],
      { input: zip }
    )
    assert.notEqual(r.status, 0)
    assert.deepEqual(await readdir(outside), [])
    assert.deepEqual(await readdir(base), [])
  }
})

test('remote-to-remote relay quotes paths and runs each helper on its selected SSH endpoint', async (t) => {
  const { root, source, base } = await fixture(t)
  await writeFile(join(source, 'payload'), 'two endpoints')
  const bin = join(root, 'bin'),
    log = join(root, 'ssh-calls')
  await mkdir(bin)
  const shim = join(bin, 'ssh')
  await writeFile(
    shim,
    `#!/bin/sh
while [ "$1" != '--' ]; do shift; done
shift
case "$1" in from-fixture|to-fixture) ;; *) exit 69 ;; esac
printf '%s\\n' "$1" >> "$ORCA_TEST_SSH_LOG"
exec /bin/sh -c "$2"
`,
    { mode: 0o700 }
  )
  const script = `import {copyProject} from ${JSON.stringify(new URL('./sync-transport.mjs', import.meta.url).href)};
const result=await copyProject({from:'from-fixture',to:'to-fixture',origin:'remote',kind:'folder',path:process.argv[1],base:process.argv[2],history:'',signal:AbortSignal.timeout(15000)}); console.log(JSON.stringify(result));`
  const out = JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', script, source, base], {
      encoding: 'utf8',
      env: { ...process.env, PATH: bin + ':' + process.env.PATH, ORCA_TEST_SSH_LOG: log }
    })
  )
  assert.equal(await readFile(join(out.path, 'payload'), 'utf8'), 'two endpoints')
  assert.equal(await readFile(log, 'utf8'), 'from-fixture\nto-fixture\n')
})

test('SSH filesystem identity is stable across repeated requests and distinct for independent machines', async (t) => {
  const { root } = await fixture(t)
  const proof = (base) => JSON.parse(execFileSync('python3', ['-I', '-c', fileHelper, 'proof', join(root, base)]))
  const a = proof('machine-a'),
    b = proof('machine-b')
  assert.deepEqual(proof('machine-a'), a)
  assert.notEqual(a.head, b.head)
  assert.equal(git(a.path, 'rev-parse', 'HEAD').trim(), a.head)
  assert.equal(git(a.path, 'status', '--porcelain'), '')
})

test('imports an earlier handoff transcript without treating an unrelated conversation.md as history', async (t) => {
  const { source, copy } = await fixture(t)
  const file = join(source, 'conversation.md')
  await writeFile(file, 'unrelated project document')
  let r = await copy(source, '\nnext\n')
  assert.doesNotMatch(await readFile(join(r.path, '.orca-handoff/conversation.md'), 'utf8'), /unrelated/)
  const legacy = '# 早期交接\n\n来源会话 `a5ef3e42-a04a-470d-8983-aa4cdf52b8ef`\n\noriginal code'
  await writeFile(file, legacy)
  r = await copy(source, '\nnext\n')
  assert.match(await readFile(join(r.path, '.orca-handoff/conversation.md'), 'utf8'), /original code\nnext/)
  assert.equal(await readFile(join(r.path, 'conversation.md'), 'utf8'), legacy)
})

test('removing a managed handoff file refuses an incomplete return or reuse and leaves both workspaces intact', async (t) => {
  const { source, root, copy } = await fixture(t)
  const a = await copy(source, '\nfirst\n')
  await unlink(join(a.path, '.orca-handoff/conversation.md'))
  await assert.rejects(copy(a.path, '\nreturn\n', join(root, 'back')), /原副本的交接记录/)
  await assert.rejects(copy(source, '\nfirst\n'), /目标副本的交接记录/)
  assert.deepEqual(await readdir(source), [])
  assert.deepEqual(await readdir(join(a.path, '.orca-handoff')), [])
})
