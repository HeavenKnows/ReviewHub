import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Progress } from './codexSession'
import type { Task } from './model'

// The CLI lives on the workspace host (including Remote SSH). The protocol is private stdio.
function connect(node: string, cli: string, root: string, env: NodeJS.ProcessEnv) {
  const child = spawn(node, [cli, 'repair-worker', '--repo', root], {
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const requests = new Map<
    string,
    { progress: Progress; resolve: (t: Task) => void; reject: (e: Error) => void }
  >()
  let timer: NodeJS.Timeout | undefined
  let closed = false
  const retire = () => {
    closed = true
    clearTimeout(timer)
    child.stdin.end()
  }
  const fail = () => {
    retire()
    for (const req of requests.values()) req.reject(Error('修复进程已断开，请核对任务状态。'))
    requests.clear()
  }
  child.once('error', fail)
  child.once('close', fail)
  child.stdin.on('error', fail)
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    let data
    try {
      data = JSON.parse(line)
    } catch {
      return
    }
    const req = requests.get(data?.id)
    if (!req) return
    if (typeof data.message === 'string') return req.progress(data.message, data.activity)
    requests.delete(data.id)
    if (!requests.size && !closed) timer = setTimeout(retire, 15 * 60 * 1000)
    if (data.error) req.reject(Error(data.error))
    else req.resolve(data.result)
  })
  return {
    retire,
    get closed() {
      return closed
    },
    run(id: string, progress: Progress) {
      if (requests.has(id)) throw Error('任务已在运行。')
      clearTimeout(timer)
      return new Promise<Task>((resolve, reject) => {
        requests.set(id, { progress, resolve, reject })
        child.stdin.write(JSON.stringify({ id }) + '\n')
      })
    },
  }
}

export class RepairWorker {
  private key = ''
  private client?: ReturnType<typeof connect>
  run(
    node: string,
    cli: string,
    env: NodeJS.ProcessEnv,
    t: Task,
    progress: Progress,
    owner = t.payload.repositoryRoot,
  ) {
    const root = t.payload.repositoryRoot
    const key = JSON.stringify([
      root,
      t.reviewId,
      node,
      env.REVIEWHUB_HOME,
      env.REVIEWHUB_CODEX,
      t.model,
      t.effort,
    ])
    if (!this.client || this.client.closed || this.key !== key) {
      this.dispose()
      this.client = connect(node, cli, owner, env)
      this.key = key
    }
    return this.client.run(t.id, progress)
  }
  dispose() {
    this.client?.retire()
    this.client = undefined
  }
}
