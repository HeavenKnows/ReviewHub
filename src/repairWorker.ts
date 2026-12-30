import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Progress } from './codexSession'
import type { Task } from './model'

// The CLI lives on the workspace host (including Remote SSH). The protocol is private stdio.
function connect<T>(
  node: string,
  cli: string,
  root: string,
  env: NodeJS.ProcessEnv,
  mode: 'repair-worker' | 'review-worker',
) {
  const child = spawn(node, [cli, mode, '--repo', root], {
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const requests = new Map<
    string,
    { progress: Progress; resolve: (t: T) => void; reject: (e: Error) => void }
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
    for (const req of requests.values())
      req.reject(
        Error(
          mode === 'repair-worker'
            ? '修复进程已断开，请核对修复状态。'
            : '审查进程已断开，请刷新确认保存结果。',
        ),
      )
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
    // The repair worker owns the ephemeral Codex thread for this review.
    if (mode === 'review-worker' && !requests.size && !closed) timer = setTimeout(retire, 15 * 60 * 1000)
    if (data.error) req.reject(Error(data.error))
    else req.resolve(data.result)
  })
  return {
    retire,
    get closed() {
      return closed
    },
    run(id: string, progress: Progress, request?: object) {
      if (requests.has(id)) throw Error('请求正在处理。')
      clearTimeout(timer)
      return new Promise<T>((resolve, reject) => {
        requests.set(id, { progress, resolve, reject })
        child.stdin.write(JSON.stringify({ id, request }) + '\n')
      })
    },
  }
}

export class RepairWorker {
  private key = ''
  private client?: ReturnType<typeof connect<Task>>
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
      cli,
      owner,
    ])
    if (!this.client || this.client.closed || this.key !== key) {
      this.dispose()
      this.client = connect<Task>(node, cli, owner, env, 'repair-worker')
      this.key = key
    }
    return this.client.run(t.id, progress)
  }
  async steer(taskId: string, text: string, commentId?: string) {
    if (!this.client || this.client.closed) throw Error('当前会话已结束，请等修复结束后补充。')
    await this.client.run(randomUUID(), () => {}, { op: 'steer', taskId, text, commentId })
  }
  dispose() {
    this.client?.retire()
    this.client = undefined
  }
}

// Short interactive operations share a process, separate from long-running model calls.
// Never replay an interrupted write. Each request still validates the worktree and revision.
export class ReviewWorker {
  private key = ''
  private client?: ReturnType<typeof connect<unknown>>
  run(node: string, cli: string, root: string, env: NodeJS.ProcessEnv, request: object) {
    const key = JSON.stringify([node, cli, root, env.REVIEWHUB_HOME])
    if (!this.client || this.client.closed || this.key !== key) {
      this.dispose()
      this.client = connect<unknown>(node, cli, root, env, 'review-worker')
      this.key = key
    }
    return this.client.run(randomUUID(), () => {}, request)
  }
  dispose() {
    this.client?.retire()
    this.client = undefined
  }
}
