import type { Task } from './model'

export function legacyHeartbeatFailure(t: Task) {
  return (
    t.state === 'cancelled' &&
    !t.cancelRequested &&
    t.warnings.includes('Check for surviving processes and partial edits.') &&
    !t.events.some((e) => e.type === 'cancel requested')
  )
}

export function repairStatus(t: Task) {
  return legacyHeartbeatFailure(t) ? '状态更新失败' : zh(t.state)
}

// Keep protocol values, persisted review data and user-authored text unchanged.
const labels = new Map(
  Object.entries({
    working: '工作树改动',
    repository: '整个仓库',
    staged: '暂存区',
    branch: '分支对比',
    commit: '提交对比',
    directory: '文件夹',
    file: '文件',
    active: '进行中',
    complete: '已完成',
    unchanged: '未改动',
    modified: '已修改',
    added: '新增',
    renamed: '已重命名',
    deleted: '已删除',
    reviewed: '已审',
    unreviewed: '待审',
    needs_rereview: '需复审',
    note: '提示',
    warning: '警告',
    blocking: '阻塞',
    draft: '草稿',
    queued: '排队中',
    running: '执行中',
    ready_for_review: '待验收',
    resolved: '已解决',
    exact: '原位置',
    mapped: '已重新定位',
    ambiguous: '位置不确定',
    outdated: '位置已失效',
    historical: '历史版本',
    manual: '手动',
    codex: 'Codex CLI',
    claude: 'Claude Code',
    codebuddy: 'CodeBuddy CLI',
    fixed: '已修复',
    partial: '部分修复',
    blocked: '受阻',
    not_addressed: '未处理',
    succeeded: '成功',
    failed: '失败',
    cancelled: '已取消',
    interrupted: '已中断',
    needs_attention: '需检查',
    human: '审查人',
    agent: '智能体',
    large: '文件过大',
    binary: '二进制文件',
    encoding: '非 UTF-8 编码',
    LFS: 'Git LFS 指针',
    'unsafe parent': '上级目录不可用',
    'link/submodule': '未展开的子模块',
    symlink: '符号链接 · 已跳过',
    'dependency/generated': '依赖或生成文件',
    'Unverified attribution. May include concurrent edits. Tests are agent-reported.':
      '改动可能包含同时进行的编辑，测试结果由 AI 提供。',
    'Lease expired. Verify writer stopped before cancellation.': '任务已中断，取消前请确认写入已停止。',
    'Check for surviving processes and partial edits.': '请检查残留进程和未完成的修改。',
    'No observed changes': '未检测到改动',
    'Unsupported Codex CLI': '当前 Codex CLI 版本不受支持。',
    'Expected a queued Codex task': '请选择排队中的 Codex 任务。',
    'Runner or report failed. Check CLI authentication, permissions, result and edits.':
      '任务执行或报告生成失败，请检查 CLI 登录状态、权限、执行结果和文件改动。',
    'Worktree unavailable. Task remains queued for manual restart.':
      '工作树不可用。任务仍在排队，请稍后手动启动。',
    'Worktree busy. Check running or interrupted tasks.': '工作树正忙，请检查正在执行或已中断的任务。',
    'Stale task. Cancel and resend.': '任务已过期，请取消后重新派发。',
    'Changed, excluded or unavailable file. Refresh and retry.':
      '文件已变化、被排除或不可用，请刷新后重试。',
    'Source changed. Refresh and select again.': '源码已变化，请刷新后重新选择。',
    'Selection outside document or splits UTF-16 pair': '选区越界或截断了字符，请重新选择。',
    'Comments or files changed. Review the selection again.': '评论或文件已变化，请重新核对选区。',
    'Outside historical review': '文件不在历史审查范围内。',
    'Unknown comment': '找不到评论。',
    'Unknown scope': '找不到该审查范围。',
    'Already queued': '任务已在队列中。',
    'HEAD changed': '当前提交已变化。',
    'Unsupported content changed': '不支持的文件内容发生了变化。',
    'Reported paths differ from observed changes': '报告中的文件与实际改动不一致。',
    'Review complete': '审查已完成',
    'Only active live reviews can dispatch': '只能在进行中的工作树审查中派发任务。',
    'No pending drafts': '没有待派发的草稿。',
    'File list changed. Refresh first.': '文件列表已变化，请先刷新快照。',
    'Finish or cancel active tasks first': '请先完成或取消进行中的任务。',
    'Resolve index conflicts first': '请先解决暂存区冲突。',
    'Unsupported content': '不支持该文件内容。',
    'Outside review': '文件不在审查范围内。',
    'Wrong host or worktree': '当前机器或工作树与审查记录不一致。',
    'Incomplete snapshot. Retry.': '快照不完整，请重试。',
    'Incomplete snapshot. Files changed during capture. Retry.': '创建快照时文件发生变化，请重试。',
    'Task already finished': '任务已结束。',
    'Confirm writer has stopped first': '请先确认写入任务已停止。',
    'No result snapshot': '暂无任务结果快照。',
    'Unknown or skipped file': '文件不存在或已跳过。',
    'Source unavailable in this snapshot': '此快照中没有可用的源码。',
  }),
)
export function zh(value: string) {
  return (
    labels.get(value) ??
    value
      .replace(/^Superseded revision: /, '评论已更新 · ')
      .replace(/^Out of scope: /, '超出修改范围 · ')
      .replace(/^Re-anchor stale comment /, '请重新定位已过期的评论 · ')
      .replace(/^Symlink or non-canonical path: /, '不支持符号链接或非规范路径 · ')
  )
}

export function fileDescription(
  file: {
    status: string
    progress: string
    skip?: string
    size?: { lines: number } | { added: number; removed: number }
  },
  count = 0,
) {
  const { size } = file
  const scale = !size
    ? ''
    : 'lines' in size
      ? size.lines + ' 行'
      : '+' + size.added + ' −' + size.removed + ' 行'
  const kind = ['modified', 'unchanged'].includes(file.status) ? '' : zh(file.status)
  return [scale, kind, file.skip ? zh(file.skip) : zh(file.progress), count ? count + ' 条评论' : '']
    .filter(Boolean)
    .join(' · ')
}
