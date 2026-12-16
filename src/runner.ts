import { spawn, execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { Tasks, markdown } from './tasks'
import { setTimeout as delay } from 'node:timers/promises'
import { check } from './model'

export async function run(core: Tasks, id: string) {
  const executable = process.env.REVIEWHUB_CODEX || 'codex'
  const queued = core.task(id)
  check(queued.mode === 'codex' && queued.state === 'queued', 'Expected a queued Codex task')
  const cwd = queued.payload.repositoryRoot
  core.verify(core.review(queued.reviewId))
  const probe = (args: string[]) =>
    execFileSync(executable, args, {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 10000,
      windowsHide: true,
    })
  const version = probe(['--version']).trim()
  check(
    version.startsWith('codex-cli ') && probe(['exec', '--help']).includes('--output-schema'),
    'Unsupported Codex CLI',
  )
  // Wait only for explicitly launched work. Never restart a task after a crash.
  const deadline = Date.now() + 30 * 60 * 1000
  let t
  while (!t) {
    core.tx(() => core.recover())
    t = core.tx(() => {
      const target = core.task(id)
      check(target.state === 'queued', 'Task no longer queued')
      const busy = core
        .writers()
        .find(
          (other) =>
            other.payload.worktreeId === target.payload.worktreeId &&
            ['running', 'interrupted'].includes(other.state),
        )
      if (!busy) return core.claim(id, 'codex', true)
      check(
        busy.state !== 'interrupted' && Date.now() < deadline,
        'Worktree unavailable. Task remains queued for manual restart.',
      )
    })
    if (!t) await delay(2000)
  }
  const output = path.join(core.home, 'tasks', id, 'result.json')
  const schema = path.join(__dirname, '../schemas/report.v1.json')
  let cancelled = false
  try {
    const child = spawn(
      executable,
      [
        'exec',
        '--ephemeral',
        '--sandbox',
        'workspace-write',
        '--json',
        '--output-schema',
        schema,
        '--output-last-message',
        output,
        '-',
      ],
      { cwd, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'] },
    )
    child.stdin.on('error', () => {})
    child.stdin.end(
      markdown(t) +
        '\nThis is an automated run. Already claimed. Do not invoke ReviewHub. Return only the report JSON.',
    )
    let count = 0,
      buffer = ''
    child.stdout.on('data', (data) => {
      buffer += String(data)
      const lines = buffer.split('\n')
      buffer = lines.pop()!.slice(-16384)
      for (const line of lines)
        try {
          if (JSON.parse(line).type === 'item.completed') count++
        } catch {}
    })
    let ticks = 0
    const timer = setInterval(() => {
      try {
        if (!core.tx(() => core.tick(id))) return
      } catch {}
      cancelled = true
      if (!child.pid) return
      try {
        if (process.platform === 'win32')
          execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' })
        else process.kill(-child.pid, ++ticks > 4 ? 'SIGKILL' : 'SIGTERM')
      } catch {}
    }, 1500)
    let code
    try {
      code = await new Promise<number | null>((resolve, reject) => {
        child.once('close', resolve)
        child.once('error', reject)
      })
    } finally {
      clearInterval(timer)
    }
    return core.tx(() => {
      const task = core.task(id)
      core.event(task, 'Codex exit ' + code + ', completed items ' + count)
      if (cancelled || task.cancelRequested)
        return core.finish(id, 'cancelled', undefined, 'Check for surviving processes and partial edits.')
      check(code === 0, 'Codex execution failed')
      return core.finish(id, 'succeeded', JSON.parse(readFileSync(output, 'utf8')))
    })
  } catch {
    return core.tx(() =>
      core.finish(
        id,
        'failed',
        undefined,
        'Runner or report failed. Check CLI authentication, permissions, result and edits.',
      ),
    )
  }
}
