import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { Readable, Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileHelper } from './sync-files.mjs'

export const validAlias = (value) => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.@-]{0,199}$/.test(value)
const quote = (word) => "'" + word.replaceAll("'", "'\\''") + "'"

async function helper(alias, args, input, destination, signal) {
  if (alias !== null && !validAlias(alias)) throw new Error('请输入 SSH 配置中的主机别名。')
  const command = ['python3', '-I', '-c', fileHelper, ...args]
  const child =
    alias === null
      ? spawn(command[0], command.slice(1), { signal })
      : spawn(
          'ssh',
          [
            '-T',
            '-o',
            'BatchMode=yes',
            '-o',
            'StrictHostKeyChecking=yes',
            '-o',
            'ConnectTimeout=10',
            '-o',
            'ServerAliveInterval=15',
            '-o',
            'ServerAliveCountMax=3',
            '-o',
            'ClearAllForwardings=yes',
            '--',
            alias,
            command.map(quote).join(' ')
          ],
          { signal }
        )
  let reason = ''
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    reason = (reason + chunk).slice(-600)
  })
  const ended = new Promise((resolve, reject) => {
    child.once('error', () => reject(new Error('无法运行 ' + (alias === null ? 'python3' : 'SSH') + '。')))
    child.once('close', (code) =>
      code === 0
        ? resolve()
        : reject(new Error((alias === null ? '本机' : `SSH ${alias}`) + '：' + (reason.trim() || '文件传输中断。')))
    )
  })
  const writing = pipeline(input, child.stdin, { signal })
  const reading = pipeline(child.stdout, ...destination, { signal }).catch((e) => {
    child.kill()
    throw e
  })
  const results = await Promise.allSettled([ended, writing, reading])
  signal.throwIfAborted()
  for (const result of results) if (result.status === 'rejected') throw result.reason
}

async function jsonHelper(alias, args, input, signal) {
  let answer = ''
  const reply = new Writable({
    write(chunk, _, next) {
      answer += chunk.toString()
      next(answer.length > 16384 ? new Error('传输回执过大。') : undefined)
    }
  })
  await helper(alias, args, input, [reply], signal)
  return JSON.parse(answer)
}

export async function sshIdentity(alias, signal) {
  const result = await jsonHelper(alias, ['proof', '~/orca-sync'], Readable.from([]), signal)
  if (
    typeof result.path !== 'string' ||
    !posix.isAbsolute(result.path) ||
    !result.path.endsWith('/orca-sync/.orca-connection-check') ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.head)
  )
    throw new Error('SSH 主机校验记录无效。')
  return result
}

/** @param {{from:string|null,to:string|null,path:string,kind:string,origin:string,history:string,signal:AbortSignal,onPublish?:()=>void,base?:string}} options */
export async function copyProject({ from, to, path, kind, origin, history, signal, onPublish, base = '~/orca-sync' }) {
  const tmp = await mkdtemp(join(tmpdir(), 'orca-sync-'))
  try {
    const archive = join(tmp, 'project.zip')
    const digest = createHash('sha256')
    const hashStream = new Transform({
      transform(chunk, _, next) {
        digest.update(chunk)
        next(null, chunk)
      }
    })
    await helper(
      from,
      ['pack', path, kind],
      Readable.from([Buffer.from(history)]),
      [hashStream, createWriteStream(archive, { flags: 'wx', mode: 0o600 })],
      signal
    )
    onPublish?.()
    const result = await jsonHelper(
      to,
      ['install', base, origin, posix.basename(path), digest.digest('hex')],
      createReadStream(archive),
      signal
    )
    if (
      !/^[a-f0-9]{64}$/.test(result.key) ||
      !posix.isAbsolute(result.path) ||
      !['git', 'folder'].includes(result.kind) ||
      typeof result.reused !== 'boolean'
    )
      throw new Error('目标未确认副本。')
    return result
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}
