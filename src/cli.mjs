import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const name = process.platform === 'linux' ? 'orca-ide' : process.platform === 'win32' ? 'orca.exe' : 'orca'
const appContents = process.execPath.match(/^(.+?\.app\/Contents)\//)?.[1]
const resources = process.resourcesPath ?? (appContents ? join(appContents, 'Resources') : join(dirname(process.execPath), 'resources'))
const bundled = join(resources, 'bin', name)
const executable = process.env.ORCA_CLI_COMMAND || (existsSync(bundled) ? bundled : name)

/** @param {string[]} args @param {AbortSignal} signal @returns {Promise<unknown>} */
export async function queryOrca(args, signal) {
  const target = args[0] === 'computer' ? [...args, '--environment', 'local'] : args
  let stdout
  try {
    const result = await run(executable, [...target, '--json'], {
      encoding: 'utf8', windowsHide: true, timeout: (args[0] === 'agent' && args[1] === 'launch') ||
        (args[0] === 'repo' && args[1] === 'add') ? 90_000 : 8000,
      maxBuffer: 8 * 1024 * 1024, signal
    })
    stdout = result.stdout
  } catch (error) {
    signal.throwIfAborted()
    // execFile's message includes the arguments and can contain a title or the user's history filter.
    let failure
    try { failure = JSON.parse(error.stdout).error } catch {}
    const code = typeof failure?.code === 'string' && /^[a-z_]{1,80}$/.test(failure.code) ? failure.code : undefined
    // `agent show` names canonical IDs in this refusal, including for a closed chat.
    const hint = code === 'agent_provider_id' && typeof failure.message === 'string' &&
      / Address it as (orca_session_id:[\w-]+(?: or orca_session_id:[\w-]+)*)\.$/.exec(failure.message)
    const addresses = hint ? hint[1].split(' or ').map((address) => address.slice('orca_session_id:'.length)) : []
    const operationId = failure?.data?.operationId
    throw Object.assign(new Error(code ? `Orca CLI：${code}` : 'Orca CLI 未能完成操作。'), {
      code, addresses, ...(typeof operationId === 'string' && /^[\w-]{1,160}$/.test(operationId) ? { operationId } : {})
    })
  }
  const reply = JSON.parse(stdout)
  if (reply?.ok !== true || !reply.result) throw new Error('Orca CLI 未返回查询结果。')
  return reply.result
}
