import { createHash } from 'node:crypto'

/** @param {...(string|null)} parts @returns {string} */
export function identity(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

/** @param {import('./model').Summary} summary */
export function sessionKey(summary) {
  return summary.remoteChat
    ? identity('orca-chat', summary.hostId, summary.sessionId)
    : identity('session', summary.hostId, summary.agent, summary.sessionId)
}
