import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { readFileSync } from 'node:fs'
import type { Task } from './model'

export type Activity = {
  steerable?: boolean
  phase?: string
  preview?: string
  sessionInfo?: Task['sessionInfo']
  session?: 'new' | 'continued' | 'cli'
}
export type Progress = (message: string, activity?: Activity) => void

function start(executable: string, cwd: string) {
  return spawn(executable, ['app-server'], {
    cwd,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'ignore'],
  })
}

// Keep command arguments, environment variables and output out of the transcript.
function describeCommand(item: any) {
  const a = item.commandActions?.[0]
  if (a?.type === 'read' && typeof a.path === 'string') return '读取 ' + basename(a.path)
  if (a?.type === 'search') return '搜索代码'
  if (a?.type === 'listFiles') return '查看目录'
  return '执行本地命令'
}

// One ephemeral, serial writer per IDE review. Never recover a different CLI's "latest" thread.
export class CodexSession {
  private child?: ReturnType<typeof start>
  private thread = ''
  private key = ''
  private used = false
  private reason = '当前修复进程首次连接'
  get info(): Task['sessionInfo'] {
    if (!this.thread) return { reason: '无法建立 Codex 会话，使用独立 CLI' }
    return {
      tag: createHash('sha256').update(this.thread).digest('hex').slice(0, 8),
      reason: this.used ? undefined : this.reason,
    }
  }
  private serial = 0
  private current?: { taskId: string; threadId: string; turnId: string }
  private activeComments = new Set<string>()
  private steering?: { id: number; finish: (accepted: boolean) => void; turnId: string }
  async steer(taskId: string, text: string, commentId?: string) {
    const current = this.current
    if (commentId && !this.activeComments.has(commentId)) return false
    if (!current || current.taskId !== taskId || this.steering || !text.trim() || text.length > 4000)
      return false
    const id = ++this.serial
    return new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => finish(false), 10000)
      const finish = (ok: boolean) => {
        clearTimeout(timeout)
        if (this.steering?.id === id) this.steering = undefined
        resolve(ok)
      }
      this.steering = { id, finish, turnId: current.turnId }
      try {
        this.send({
          id,
          method: 'turn/steer',
          params: {
            threadId: current.threadId,
            expectedTurnId: current.turnId,
            input: [
              {
                type: 'text',
                text:
                  '补充要求（保留原任务的范围约束和报告格式）\n' +
                  (commentId ? '以下补充仅针对 commentId ' + commentId + '，其他评论的要求不变。\n' : '') +
                  text,
              },
            ],
          },
        })
      } catch {
        finish(false)
      }
    })
  }
  private pending?: { id: number; resolve: (value: any) => void; reject: (err: Error) => void }
  private events?: (method: string, params: any) => void
  private failed?: (e: Error) => void
  private send(value: object) {
    if (!this.child) throw Error('Codex disconnected')
    this.child.stdin.write(JSON.stringify(value) + '\n')
  }
  private async call(method: string, params: object) {
    const id = ++this.serial
    const timeout = setTimeout(() => this.dispose('Codex 连接超时'), 15000)
    try {
      return await new Promise<any>((resolve, reject) => {
        this.pending = { id, resolve, reject }
        this.send({ id, method, params })
      })
    } finally {
      clearTimeout(timeout)
      this.pending = undefined
    }
  }
  async prepare(executable: string, t: Task) {
    const cwd = t.payload.repositoryRoot
    const key = JSON.stringify([executable, cwd, t.payload.worktreeId, t.reviewId, t.model, t.skills])
    // Effort is a turn/start option. A rejected task may have opened a thread
    // without ever submitting the first prompt.
    if (this.child && key === this.key && this.thread) return this.used ? 'continued' : 'new'
    if (this.child) this.dispose('模型、Skill 或工作树配置已变化')
    const child = (this.child = start(executable, cwd))
    const disconnect = () => {
      if (this.child === child) this.dispose('Codex 连接中断')
    }
    child.once('error', disconnect)
    child.once('close', disconnect)
    child.stdin.on('error', disconnect)
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
      if (this.child !== child) return
      let e
      try {
        e = JSON.parse(line)
      } catch {
        return
      }
      if (!e) return
      if (e.method && e.id != null) {
        // Never grant extra permissions or interactive tool requests on behalf of the user.
        this.send({ id: e.id, error: { code: -32601, message: 'Interactive request unavailable' } })
      } else if (e.method) this.events?.(e.method, e.params)
      else if (this.steering && e.id === this.steering.id) {
        this.steering.finish(!e.error && e.result?.turnId === this.steering.turnId)
      } else if (this.pending && e.id === this.pending.id) {
        if (e.error) this.pending.reject(Error('Codex request failed'))
        else this.pending.resolve(e.result)
      }
    })
    try {
      await this.call('initialize', { clientInfo: { name: 'reviewhub', title: 'ReviewHub', version: '1' } })
      this.send({ method: 'initialized' })
      const result = await this.call('thread/start', {
        cwd,
        model: t.model || undefined,
        approvalPolicy: 'never',
        sandbox: 'workspace-write',
        ephemeral: true,
      })
      if (typeof result?.thread?.id !== 'string' || !result.thread.id) throw Error('Thread unavailable')
      this.thread = result.thread.id
      this.key = key
      return 'new'
    } catch {
      this.dispose()
      return 'cli'
    }
  }
  async turn(
    t: Task,
    prompt: string,
    schema: string,
    publish: (s: string) => void,
    activity: (a: Activity) => void,
  ) {
    let turnId = '',
      report = '',
      preview = '',
      itemId = '',
      flush: NodeJS.Timeout | undefined
    const threadId = this.thread
    const clear = () => {
      clearTimeout(flush)
      flush = undefined
      preview = ''
    }
    const done = new Promise<void>((resolve, reject) => {
      this.failed = reject
      this.events = (method, p) => {
        if (!p || p.threadId !== threadId) return
        const current = p.turnId ?? p.turn?.id
        if (!current || (turnId && current !== turnId)) return
        if (method === 'turn/started') turnId = current
        const item = p.item
        if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
          if (p.itemId !== itemId) {
            clear()
            itemId = p.itemId
          }
          preview = (preview + p.delta).slice(0, 1800)
          if (!flush && preview.trim() && !preview.trimStart().startsWith('{')) {
            flush = setTimeout(() => {
              flush = undefined
              activity({ phase: 'AI 正在回复', preview })
            }, 50)
          }
        }
        if (method === 'item/started') {
          if (item?.type === 'commandExecution') publish('执行命令 · ' + describeCommand(item))
          if (item?.type === 'fileChange') activity({ phase: '正在修改文件', preview: '' })
        }
        if (method === 'item/completed') {
          if (item?.type === 'commandExecution') publish('命令结束 · 退出码 ' + (item.exitCode ?? '未知'))
          if (item?.type === 'fileChange')
            publish('修改文件 · ' + (item.changes ?? []).map((x: any) => x.path).join('、'))
          if (item?.type === 'agentMessage' && typeof item.text === 'string') {
            clear()
            if (item.text.trimStart().startsWith('{')) report = item.text
            else publish(item.text)
            activity({ phase: report ? '正在整理报告' : '正在分析代码', preview: '' })
          }
        }
        if (method === 'turn/completed') {
          if (p.turn?.status === 'completed' && report) resolve()
          else reject(Error('Codex turn incomplete'))
        }
      }
    })
    // A transport failure can precede the turn/start acknowledgement.
    void done.catch(() => {})
    try {
      const response = await this.call('turn/start', {
        threadId,
        input: [{ type: 'text', text: prompt }],
        cwd: t.payload.repositoryRoot,
        approvalPolicy: 'never',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots: [t.payload.repositoryRoot],
          networkAccess: false,
        },
        model: t.model || undefined,
        effort: t.effort,
        outputSchema: JSON.parse(readFileSync(schema, 'utf8')),
      })
      if (!response?.turn?.id || (turnId && response.turn.id !== turnId))
        throw Error('Unexpected Codex turn')
      turnId = response.turn.id
      this.activeComments = new Set(t.payload.comments.map((c) => c.id))
      this.current = { taskId: t.id, threadId, turnId }
      activity({ steerable: true })
      await done
      this.used = true
      return JSON.parse(report)
    } finally {
      clear()
      this.current = undefined
      this.steering?.finish(false)
      activity({ steerable: false })
      this.failed = undefined
      this.events = undefined
    }
  }
  dispose(reason = '上次修复中断') {
    if (this.child) this.reason = reason
    this.used = false
    const child = this.child
    this.child = undefined
    this.thread = ''
    this.current = undefined
    this.steering?.finish(false)
    this.failed?.(Error('Codex disconnected'))
    this.pending?.reject(Error('Codex disconnected'))
    if (!child?.pid || child.exitCode !== null || child.signalCode) return
    child.stdin.end()
    try {
      if (process.platform === 'win32')
        execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
          stdio: 'ignore',
          windowsHide: true,
        })
      else process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill()
    }
  }
}
