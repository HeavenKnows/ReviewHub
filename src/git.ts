import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { check, hash, uid, now, relativePath, Snapshot, Entry, MergeOverride } from './model'
import { mergeEdits } from './mergeEdits'

const maxSize = 2 * 1024 * 1024
const excluded = /(^|\/)(node_modules|vendor|dist|build|coverage|\.venv|\.next)(\/|$)/
function gitEnv() {
  const env = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
  } as NodeJS.ProcessEnv
  for (const key of Object.keys(env))
    if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete env[key]
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_COMMON_DIR',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
  ])
    delete env[key]
  return env
}
function git(root: string, args: string[], input?: string | Buffer): Buffer {
  const env = gitEnv()
  try {
    return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd: root,
      env,
      input,
      stdio: 'pipe',
      timeout: 30000,
      maxBuffer: 128 * 1024 * 1024,
      windowsHide: true,
    })
  } catch (e: any) {
    throw Object.assign(
      Error(
        'Git ' +
          args[0] +
          ' failed (' +
          (e.code || e.status) +
          '). ' +
          String(e.stderr || '')
            .split('\n')[0]
            .slice(0, 180),
      ),
      { status: e.status },
    )
  }
}
function line(root: string, ...args: string[]) {
  return git(root, args)
    .toString()
    .replace(/\r?\n$/, '')
}
export function identify(dir: string, host: string) {
  // Git and Node can spell the same Windows drive differently. Derive both
  // paths from Git so the caller's spelling cannot change the worktree ID.
  const paths = line(
    dir,
    'rev-parse',
    '--show-toplevel',
    '--path-format=absolute',
    '--git-common-dir',
  ).split(/\r?\n/)
  // Older Git may echo the unknown option. Paths can also contain newlines.
  const absolute = paths.length === 2 && paths.every((p) => path.isAbsolute(p))
  const root = fs.realpathSync(absolute ? paths[0] : line(dir, 'rev-parse', '--show-toplevel'))
  const commonDir = fs.realpathSync(
    absolute ? paths[1] : path.resolve(root, line(root, 'rev-parse', '--git-common-dir')),
  )
  const repositoryId = hash(JSON.stringify([host, commonDir]))
  return { root, commonDir, repositoryId, worktreeId: treeId(repositoryId, root) }
}
function treeId(repositoryId: string, root: string) {
  return hash(JSON.stringify([repositoryId, root]))
}
export function worktrees(project: ReturnType<typeof identify>) {
  const records = git(project.root, ['worktree', 'list', '--porcelain', '-z']).toString().split('\0\0')
  return records.flatMap((record) => {
    const fields = record.split('\0')
    if (
      !fields[0].startsWith('worktree ') ||
      fields.includes('bare') ||
      fields.some((s) => s === 'prunable' || s.startsWith('prunable '))
    )
      return []
    const location = fields[0].slice('worktree '.length)
    if (!path.isAbsolute(location)) return []
    let root: string
    try {
      root = fs.realpathSync(location)
    } catch {
      // A locked worktree may be on a currently unmounted drive.
      return []
    }
    const worktreeId = treeId(project.repositoryId, root)
    const branch = fields
      .find((s) => s.startsWith('branch '))
      ?.slice(7)
      .replace(/^refs\/heads\//, '')
    const head = fields.find((s) => s.startsWith('HEAD '))?.slice(5, 13)
    return [
      {
        root,
        worktreeId,
        branch,
        head,
        current: worktreeId === project.worktreeId,
        locked: fields.some((s) => s === 'locked' || s.startsWith('locked ')),
      },
    ]
  })
}
export function resolveOid(root: string, ref: string) {
  check(ref, 'Missing ref')
  return line(root, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}')
}
export function mergeBase(root: string, a: string, b: string) {
  try {
    return line(root, 'merge-base', a, b)
  } catch (error: any) {
    if (error.status === 1) throw Error('未找到共同祖先，请检查基准分支或本地提交历史是否完整。')
    throw error
  }
}
export type Comparison = { base: string; target: string }

function ancestor(root: string, a: string, b: string) {
  if (a === b) return true
  try {
    git(root, ['merge-base', '--is-ancestor', a, b])
    return true
  } catch (e: any) {
    if (e.status === 1) return false
    throw e
  }
}
// Order ranges by ancestry, never by timestamps. Preserve the
// user's order for independent branches and for a range and its inverse.
export function orderComparisons<T extends Comparison>(root: string, pairs: T[]) {
  const ordered: T[] = []
  for (const pair of pairs) {
    if (ordered.some((p) => p.base === pair.base && p.target === pair.target)) continue
    const before = ordered.findIndex((p) => {
      if (p.target === pair.base) return false
      if (pair.target === p.base) return true
      return (
        pair.base !== p.base &&
        ancestor(root, pair.base, p.base) &&
        (ancestor(root, pair.target, p.base) || ancestor(root, p.base, pair.target))
      )
    })
    ordered.splice(before < 0 ? ordered.length : before, 0, pair)
  }
  return ordered
}
function currentHead(root: string) {
  try {
    return resolveOid(root, 'HEAD')
  } catch {
    line(root, 'symbolic-ref', 'HEAD')
    return null
  }
}
export function safePath(root: string, p: string) {
  relativePath.parse(p)
  let file = root
  for (const part of p.split('/')) {
    file = path.join(file, part)
    const st = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!st) break
    check(!st.isSymbolicLink() && fs.realpathSync(file) === file, 'Symlink or non-canonical path: ' + p)
  }
  return file
}
function list(root: string, args: string[]) {
  const bytes = git(root, args),
    s = bytes.toString()
  check(Buffer.from(s).equals(bytes), 'Non UTF-8 Git path')
  return s.split('\0').filter(Boolean)
}
// Only enter an initialized checkout at a recorded gitlink. Never let Git
// discover the parent repository through an empty submodule directory.
export function submoduleRoot(root: string, name: string) {
  const dir = safePath(root, name)
  const dot = path.join(dir, '.git')
  const st = fs.lstatSync(dot, { throwIfNoEntry: false })
  if (!st || st.isSymbolicLink()) return
  if (st.isFile()) {
    if (st.size > 8192) return
    const link = /^gitdir: (.+)$/.exec(fs.readFileSync(dot, 'utf8').trim())
    if (!link) return
    const destination = fs.realpathSync(path.resolve(dir, link[1]))
    const allowed = line(root, 'rev-parse', '--git-dir', '--git-common-dir')
      .split(/\r?\n/)
      .some((base) => {
        const relative = path.relative(
          path.join(fs.realpathSync(path.resolve(root, base)), 'modules'),
          destination,
        )
        return (
          !!relative &&
          !path.isAbsolute(relative) &&
          relative !== '..' &&
          !relative.startsWith('..' + path.sep)
        )
      })
    if (!allowed) return
  } else if (!st.isDirectory()) return
  if (fs.realpathSync(line(dir, 'rev-parse', '--show-toplevel')) === dir) return dir
}
function trackedChanges(root: string, base: string, target?: string) {
  return list(root, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--name-only',
    '--no-renames',
    '-z',
    base,
    ...(target ? [target] : []),
    '--',
  ])
}
export function changedPaths(root: string, base: string, target?: string) {
  const paths = trackedChanges(root, base, target)
  if (!target)
    for (const p of list(root, ['ls-files', '--others', '--exclude-standard', '-z'])) paths.push(p)
  return paths.filter((p) => relativePath.safeParse(p).success)
}
// The module picker lists names only, including one level of initialized modules.
export function scopePaths(root: string, includeModules = true) {
  const names = (cwd: string) => list(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])
  const paths = new Set(names(root))
  if (includeModules)
    for (const row of list(root, ['ls-files', '--stage', '-z'])) {
      if (!row.startsWith('160000 ')) continue
      const name = row.slice(row.indexOf('\t') + 1)
      paths.delete(name)
      try {
        const sub = submoduleRoot(root, name)
        if (sub) for (const p of names(sub)) if (!excluded.test(p)) paths.add(name + '/' + p)
      } catch {
        /* Unavailable modules are identified in the review. */
      }
    }
  return [...paths].filter((p) => !excluded.test(p) && relativePath.safeParse(p).success)
}
export type Put = (h: string, text: string) => void
function entry(buf: Buffer, mode: string, put: Put): Entry {
  const h = hash(buf),
    text = buf.toString()
  const skip = buf.includes(0)
    ? 'binary'
    : !Buffer.from(text).equals(buf)
      ? 'encoding'
      : text.startsWith('version https://git-lfs.github.com/spec/')
        ? 'LFS'
        : undefined
  if (!skip) put(h, text)
  return { hash: h, mode, skip, lines: skip ? undefined : lineCount(text) }
}
function blank(reason: string, head: string | null): Snapshot {
  return { id: uid(), at: now(), reason, head, files: Object.create(null), complete: true }
}
function pathFilter(only?: Set<string>) {
  return only && only.size <= 128 && [...only].join('').length < 6000 ? [...only] : []
}
export function tree(root: string, ref: string | null, put: Put, index = false, only?: Set<string>) {
  const snap = blank(index ? 'index' : 'base', ref)
  if ((!ref && !index) || only?.size === 0) return snap
  const rows = list(
    root,
    index
      ? ['ls-files', '--stage', '-z']
      : ['--literal-pathspecs', 'ls-tree', '-r', '-l', '-z', ref!, '--', ...pathFilter(only)],
  )
  // Index entries omit sizes. Query metadata before requesting any blob contents.
  const sizes = new Map<string, number>()
  if (index && rows.length) {
    const ids = rows.map((row) => row.split(' ', 2)[1])
    const info = git(root, ['cat-file', '--batch-check'], ids.join('\n') + '\n')
      .toString()
      .trim()
      .split('\n')
    for (const row of info) {
      const [id, , size] = row.split(' ')
      sizes.set(id, Number(size))
    }
  }
  let queuedBytes = 0
  let queue: { p: string; mode: string; oid: string }[] = []
  function flush() {
    if (!queue.length) return
    const data = git(root, ['cat-file', '--batch'], queue.map((q) => q.oid + '\n').join(''))
    let i = 0
    for (const { p, mode } of queue) {
      const end = data.indexOf(10, i),
        size = Number(data.toString('ascii', i, end).split(' ')[2])
      check(Number.isInteger(size) && size >= 0 && end + size < data.length, 'Invalid blob')
      snap.files[p] =
        size > maxSize
          ? { mode, hash: 'large', skip: 'large' }
          : entry(data.subarray(end + 1, end + 1 + size), mode, put)
      i = end + size + 2
    }
    queuedBytes = 0
    queue = []
  }
  for (const row of rows) {
    const pos = row.indexOf('\t'),
      p = relativePath.parse(row.slice(pos + 1)),
      parts = row.slice(0, pos).split(/ +/)
    const mode = parts[0],
      oid = parts[index ? 1 : 2]
    if (only && !only.has(p)) continue
    if (index) check(parts[2] === '0', 'Resolve index conflicts first')
    const skip = !mode.startsWith('100')
      ? mode === '120000'
        ? 'symlink'
        : 'link/submodule'
      : (sizes.get(oid) ?? Number(parts[3])) > maxSize
        ? 'large'
        : undefined
    if (skip) {
      snap.files[p] = { mode, hash: oid, skip }
      continue
    }
    queue.push({ p, mode, oid })
    queuedBytes += sizes.get(oid) ?? Number(parts[3])
    if (queue.length >= 512 || queuedBytes >= 12 * 1024 * 1024) flush()
  }
  flush()
  return snap
}
type Stage = { mode: string; oid: string }
function resolveTextConflict(
  run: (args: string[], input?: Buffer) => Buffer,
  file: string,
  stages: Map<number, Stage>,
  pair: Comparison,
  put: Put,
  overrides: MergeOverride[],
) {
  const base = stages.get(1),
    ours = stages.get(2),
    theirs = stages.get(3)
  check(
    ours && theirs && [...stages.values()].every((s) => /^100(644|755)$/.test(s.mode)),
    '文件类型或删除冲突。',
  )
  const read = (stage: Stage) => {
    check(Number(run(['cat-file', '-s', stage.oid])) <= maxSize, '文件超过 2 MiB。')
    const data = run(['cat-file', 'blob', stage.oid])
    const text = data.toString()
    check(
      !data.includes(0) &&
        Buffer.from(text).equals(data) &&
        !text.startsWith('version https://git-lfs.github.com/spec/'),
      '仅支持 UTF-8 源码。',
    )
    return text
  }
  const previous = read(ours),
    incoming = read(theirs)
  const patch = (from: Stage, to: Stage) =>
    run([
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--no-indent-heuristic',
      '--diff-algorithm=myers',
      '--unified=0',
      '--inter-hunk-context=0',
      from.oid,
      to.oid,
    ]).toString()
  const merged = base
    ? mergeEdits(read(base), previous, incoming, patch(base, ours), patch(base, theirs))
    : {
        text: incoming,
        overrides:
          previous === incoming
            ? []
            : [{ line: 1, lines: lineCount(incoming), before: previous, after: incoming }],
      }
  check(Buffer.byteLength(merged.text) <= maxSize, '合并后文件超过 2 MiB。')
  const mode = theirs.mode === base?.mode ? ours.mode : theirs.mode
  const oid = run(['hash-object', '-w', '--stdin'], Buffer.from(merged.text)).toString().trim()
  run(['update-index', '--add', '--cacheinfo', mode + ',' + oid + ',' + file])
  for (const { line, lines, before, after } of merged.overrides) {
    const beforeHash = hash(before),
      afterHash = hash(after)
    put(beforeHash, before)
    put(afterHash, after)
    overrides.push({ path: file, base: pair.base, target: pair.target, line, lines, beforeHash, afterHash })
  }
}
function collapseRanges(root: string, pairs: Comparison[]) {
  // Collapse adjacent and overlapping forward ranges only if the entire
  // interval was selected. A gap always requires an independent patch.
  const ranges: Comparison[] = []
  for (const pair of pairs) {
    const prior = ranges.at(-1)
    if (prior && prior.target === pair.base) {
      prior.target = pair.target
      continue
    }
    if (
      prior &&
      ancestor(root, pair.base, prior.target) &&
      ancestor(root, prior.base, pair.base) &&
      ancestor(root, pair.base, pair.target)
    ) {
      if (ancestor(root, pair.target, prior.target)) continue
      if (ancestor(root, prior.target, pair.target)) {
        prior.target = pair.target
        continue
      }
    }
    ranges.push({ ...pair })
  }
  return ranges
}
export function childRanges(root: string, pairs: Comparison[], links: Map<string, Comparison[]>) {
  const ranges = collapseRanges(root, pairs)
  if (ranges.length === 1) return
  // Git cannot replay gitlinks as source patches. Retain the exact selected
  // child ranges; comparing just the first and last SHA would include gaps.
  for (const { base, target } of ranges) {
    const rows = list(root, [
      'diff',
      '--raw',
      '--no-renames',
      '--no-abbrev',
      '--ignore-submodules=none',
      '-z',
      base,
      target,
      '--',
    ])
    for (let i = 0; i < rows.length; i += 2) {
      const [oldMode, newMode, from, to] = rows[i].split(' ')
      if (oldMode !== ':160000' || newMode !== '160000') continue
      const name = relativePath.parse(rows[i + 1])
      const selected = links.get(name) ?? []
      selected.push({ base: from, target: to })
      links.set(name, selected)
    }
  }
}
// An empty disposable repository borrows only the source object database.
// read-tree/apply/write-tree never operate on the user's index or worktree.
export function combinedTree(
  root: string,
  pairs: Comparison[],
  put: Put,
  overrides: MergeOverride[],
  links?: Map<string, Comparison[]>,
  only?: Set<string>,
) {
  const ranges = collapseRanges(root, pairs)
  if (ranges.length === 1) return tree(root, ranges[0].target, put, false, only)
  if (links) childRanges(root, ranges, links)
  const objects = path.resolve(root, line(root, 'rev-parse', '--git-path', 'objects'))
  check(!/[\r\n]/.test(objects), '不支持路径含换行符的 Git 对象目录。')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewhub-merge-'))
  try {
    const format = pairs[0].target.length === 64 ? 'sha256' : 'sha1'
    git(temp, ['init', '--quiet', '--template=', '--object-format=' + format])
    fs.writeFileSync(
      path.join(temp, '.git', 'objects', 'info', 'alternates'),
      objects.split(path.sep).join('/') + '\n',
    )
    const run = (args: string[], input?: Buffer) =>
      git(temp, ['-c', 'core.hooksPath=.git/hooks', '-c', 'apply.ignoreWhitespace=no', ...args], input)
    run(['read-tree', ranges[0].target])
    for (const { base, target } of ranges.slice(1)) {
      const patch = run([
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--binary',
        '--full-index',
        '--find-renames',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        base,
        target,
        '--',
        ...Array.from(links?.keys() ?? [], (name) => ':(exclude,literal)' + name),
      ])
      if (!patch.length) continue
      try {
        run(['apply', '--cached', '--3way', '--whitespace=nowarn', '-'], patch)
      } catch (e) {
        const label = base.slice(0, 8) + ' → ' + target.slice(0, 8)
        const conflicts = new Map<string, Map<number, Stage>>()
        for (const row of list(temp, ['ls-files', '--unmerged', '-z'])) {
          const tab = row.indexOf('\t')
          const file = relativePath.parse(row.slice(tab + 1))
          const [mode, oid, stage] = row.slice(0, tab).split(' ')
          const stages = conflicts.get(file) ?? new Map<number, Stage>()
          stages.set(Number(stage), { mode, oid })
          conflicts.set(file, stages)
        }
        if (!conflicts.size || (e as { status?: number }).status !== 1) {
          const files = list(temp, ['diff', '--name-only', '-z', base, target, '--'])
          throw Error(
            '无法合并 ' +
              label +
              '。涉及文件 ' +
              files.slice(0, 5).join('、') +
              '。请检查是否缺少依赖提交。' +
              String(e),
          )
        }
        for (const [file, stages] of conflicts) {
          try {
            resolveTextConflict(run, file, stages, { base, target }, put, overrides)
          } catch (error) {
            throw Error('无法合并 ' + label + '。冲突文件 ' + file + '。' + String(error))
          }
        }
      }
    }
    if (links)
      for (const [name, changes] of links) {
        run(['update-index', '--add', '--cacheinfo', '160000,' + changes.at(-1)!.target + ',' + name])
      }
    const snapshot = tree(temp, run(['write-tree']).toString().trim(), put, false, only)
    snapshot.head = null
    snapshot.reason = 'combined'
    return snapshot
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}
export function committed(root: string, put: Put) {
  return tree(root, currentHead(root), put)
}
export function isSource(root: string, p: string) {
  return list(root, [
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '-z',
    '--',
    ':(literal)' + p,
  ]).includes(p)
}
// Read only the paths referenced by a frozen comparison's repair. Never
// substitute the reviewed revision for the actual file on disk.
export function workingEntry(root: string, p: string, put: Put, mode?: string) {
  const file = safePath(root, p)
  const st = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!st) return
  check(st.isFile() && st.size <= maxSize, '无法读取工作树文件 · ' + p)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    const currentMode =
      process.platform === 'win32' ? mode || '100644' : st.mode & 0o111 ? '100755' : '100644'
    return entry(fs.readFileSync(fd), currentMode, put)
  } finally {
    fs.closeSync(fd)
  }
}
export function stillMatches(root: string, p: string, expected?: Entry) {
  const file = safePath(root, p)
  const st = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!expected) return !st
  if (!st?.isFile() || st.size > maxSize) return false
  if (process.platform !== 'win32' && expected.mode !== (st.mode & 0o111 ? '100755' : '100644'))
    return false
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    return hash(fs.readFileSync(fd)) === expected.hash
  } finally {
    fs.closeSync(fd)
  }
}
export function disk(
  root: string,
  reason: string,
  put: Put,
  explicit: string[] = [],
  only?: Set<string>,
  branchBase?: string,
) {
  function capture() {
    const snap = blank(reason, currentHead(root))
    if (only?.size === 0) return snap
    const filter = pathFilter(only)
    const tracked = list(root, [
      '--literal-pathspecs',
      'ls-files',
      '--cached',
      '--stage',
      '-z',
      '--',
      ...filter,
    ])
    const paths = new Map<string, string>()
    const links = new Map<string, string>()
    for (const row of tracked) {
      const p = row.slice(row.indexOf('\t') + 1)
      if (only && !only.has(p)) continue
      paths.set(p, row.slice(0, 6))
      if (row.startsWith('160000 ')) links.set(p, row.split(' ', 2)[1])
    }
    const untracked = list(root, [
      '--literal-pathspecs',
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      ...filter,
    ])
    // Git accounts for clean filters, EOL conversions, sparse checkouts and
    // core.fileMode. Keep the full raw snapshot for navigation and anchors.
    if (branchBase)
      snap.branchPaths = [...new Set([...trackedChanges(root, branchBase), ...untracked])].filter(
        (p) => relativePath.safeParse(p).success,
      )
    for (const p of untracked)
      if (!paths.has(p) && !p.endsWith('/') && (!only || only.has(p))) paths.set(p, '')
    for (const [p, mode] of paths) {
      relativePath.parse(p)
      if (mode === '160000') {
        snap.files[p] = { mode, hash: links.get(p)!, skip: 'link/submodule' }
        continue
      }
      const file = path.join(root, ...p.split('/'))
      if (p.includes('/')) {
        try {
          safePath(root, p.slice(0, p.lastIndexOf('/')))
        } catch {
          snap.files[p] = { hash: 'unsafe', mode, skip: 'unsafe parent' }
          continue
        }
      }
      const st = fs.lstatSync(file, { throwIfNoEntry: false })
      if (!st) continue
      const m = st.isSymbolicLink()
        ? '120000'
        : !st.isFile()
          ? '160000'
          : process.platform === 'win32'
            ? mode || '100644'
            : st.mode & 0o111
              ? '100755'
              : '100644'
      const skip = !st.isFile()
        ? m === '120000'
          ? 'symlink'
          : 'link/submodule'
        : st.size > maxSize
          ? 'large'
          : excluded.test(p) && !explicit.includes(p)
            ? 'dependency/generated'
            : undefined
      if (skip) {
        snap.files[p] = { hash: hash([st.size, st.mtimeMs, m].join('/')), mode: m, skip }
        continue
      }
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
      try {
        snap.files[p] = entry(fs.readFileSync(fd), m, put)
      } finally {
        fs.closeSync(fd)
      }
    }
    return snap
  }
  let a = capture()
  for (let i = 0; i < 2; i++) {
    const b = capture()
    if (
      a.head === b.head &&
      JSON.stringify(a.branchPaths) === JSON.stringify(b.branchPaths) &&
      JSON.stringify(a.files) === JSON.stringify(b.files)
    )
      return b
    a = b
  }
  a.complete = false
  return a
}
function patchText(oldText: string, newText: string) {
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'rh-'))
  try {
    for (const [key, text] of [
      ['a', oldText],
      ['b', newText],
    ])
      fs.writeFileSync(path.join(tmp, key), text, { mode: 0o600 })
    try {
      execFileSync(
        'git',
        ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '-U0', 'a', 'b'],
        { cwd: tmp, env: gitEnv(), timeout: 10000, maxBuffer: 12 * 1024 * 1024, stdio: 'pipe' },
      )
      return ''
    } catch (e: any) {
      if (e.status !== 1) throw Error('Cannot calculate hunks')
      return String(e.stdout)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}
// Replay only the change between the two worktree snapshots. A conflict
// must not import an excluded commit or overwrite the combined review.
export function projectRepair(before: string, reviewed: string, after: string) {
  const merged = mergeEdits(before, reviewed, after, patchText(before, reviewed), patchText(before, after))
  if (merged.overrides.length || Buffer.byteLength(merged.text) > maxSize) return
  return merged.text
}
export function hunks(oldText: string, newText: string) {
  return [...patchText(oldText, newText).matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(
    (m) => ({
      start: Math.max(0, +m[3] - 1),
      // A zero-length side names the line preceding the insertion point.
      oldIndex: +m[1] - Number(Number(m[2] ?? 1) !== 0),
      index: +m[3] - Number(Number(m[4] ?? 1) !== 0),
      count: Number(m[4] ?? 1),
      oldCount: Number(m[2] ?? 1),
    }),
  )
}

export function lineCount(text: string) {
  if (!text) return 0
  let lines = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++
  return lines + (text.endsWith('\n') ? 0 : 1)
}

// Compare immutable snapshot texts in batches. Numeric names keep arbitrary Git paths
// out of the numstat protocol and avoid one Git process per modified file.
export function diffStats(pairs: { before: string; after: string }[], blob: (hash: string) => string) {
  const result = pairs.map(() => ({ added: 0, removed: 0 }))
  for (let start = 0; start < pairs.length; ) {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'rh-size-'))
    try {
      fs.mkdirSync(path.join(dir, 'a'))
      fs.mkdirSync(path.join(dir, 'b'))
      let bytes = 0,
        end = start
      while (end < pairs.length && end - start < 256 && bytes < 16 * 1024 * 1024) {
        const pair = pairs[end]
        for (const [side, h] of [
          ['a', pair.before],
          ['b', pair.after],
        ]) {
          const value = blob(h)
          bytes += Buffer.byteLength(value)
          fs.writeFileSync(path.join(dir, side, String(end)), value, { mode: 0o600 })
        }
        end++
      }
      try {
        execFileSync(
          'git',
          [
            'diff',
            '--no-index',
            '--text',
            '--no-renames',
            '--no-ext-diff',
            '--no-textconv',
            '--numstat',
            '-z',
            'a',
            'b',
          ],
          { cwd: dir, env: gitEnv(), encoding: 'utf8', timeout: 15000, stdio: 'pipe' },
        )
      } catch (e: any) {
        if (e.status !== 1) throw Error('无法统计差异行数。')
        // --no-index -z uses the two-path form: added TAB removed TAB NUL a/i NUL b/i NUL.
        const rows = String(e.stdout).split('\0')
        for (let i = 0; i < rows.length - 1; i++) {
          const [add, del, name] = rows[i].split('\t')
          const file = name || rows[(i += 2)]
          const index = Number(file?.split('/').at(-1))
          check(
            Number.isInteger(index) &&
              index >= start &&
              index < end &&
              /^\d+$/.test(add) &&
              /^\d+$/.test(del),
            '无法解析差异行数。',
          )
          result[index] = { added: Number(add), removed: Number(del) }
        }
      }
      start = end
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  return result
}

// Resolve mutable refs once. Page from that immutable commit even if HEAD moves.
export type Revision = {
  oid: string
  parents: string[]
  author: string
  date: string
  subject: string
  refs: string
}
export type HistoryPage = { tip: string; rows: Revision[]; more: boolean }

function logRows(root: string, args: string[]) {
  const fields = git(root, [
    'log',
    '--no-color',
    '--no-show-signature',
    '--no-notes',
    '--topo-order',
    '--decorate=short',
    '-z',
    '--format=%H%x00%P%x00%an%x00%as%x00%s%x00%D',
    ...args,
    '--',
  ])
    .toString()
    .split('\0')
  const rows: Revision[] = []
  for (let i = 0; i + 5 < fields.length; i += 6) {
    const [oid, parents, author, date, subject, refs] = fields.slice(i, i + 6)
    rows.push({
      oid,
      parents: parents.split(' ').filter(Boolean),
      author,
      date,
      subject: subject || '（无提交说明）',
      refs,
    })
  }
  return rows
}

export function historyPage(root: string, ref: string, offset = 0): HistoryPage {
  check(
    typeof ref === 'string' && ref.trim() && !ref.includes('\0') && ref.length <= 1024,
    '请输入有效的 Git 版本。',
  )
  check(Number.isSafeInteger(offset) && offset >= 0, '无效的提交页。')
  let tip: string
  try {
    tip = resolveOid(root, ref)
  } catch {
    throw Error(ref === 'HEAD' ? '当前分支还没有提交。' : '未找到该提交，请检查分支名或提交 ID。')
  }
  check(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tip), '请输入单个提交。')
  const rows = logRows(root, ['--max-count=101', '--skip=' + offset, tip])
  return {
    tip,
    rows: rows.slice(0, 100),
    more: rows.length > 100,
  }
}

export function branchRefs(root: string) {
  const rows = git(root, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname)%00%(symref)%00%(HEAD)%00%(objectname)%00%(worktreepath)%00%(upstream)%00',
    'refs/heads',
    'refs/remotes',
  ])
    .toString()
    .split(/\0\r?\n/)
    .map((row) => row.split('\0'))
  const defaultRef = rows.find(([ref]) => ref === 'refs/remotes/origin/HEAD')?.[1]
  return rows
    .filter(([ref, symbolic]) => ref && !symbolic)
    .map(([ref, , head, oid, worktree, upstream]) => ({
      ref,
      name: ref.replace(/^refs\/(heads|remotes)\//, ''),
      oid,
      remote: ref.startsWith('refs/remotes/'),
      current: head === '*',
      worktree,
      upstream,
      defaultBase: ref === defaultRef,
    }))
}
export type Branch = ReturnType<typeof branchRefs>[number]

export function branchStart(root: string, ref: string, manual?: string) {
  const refs = branchRefs(root)
  const target = refs.find((b) => b.ref === ref)
  check(target && !target.remote && target.worktree, '该分支没有可用的工作树，请先检出分支。')
  if (manual) {
    check(manual !== ref, '请指定不同的基准。')
    const oid = resolveOid(root, manual)
    return { oid: mergeBase(root, oid, target.oid), base: manual, method: 'manual' as const }
  }
  // Only an explicit creation event is evidence of the start. A truncated
  // reflog's oldest ordinary commit is not a reliable fork point.
  const prefix = 'branch: Created from '
  let oldest: string | undefined
  try {
    oldest = line(root, 'reflog', 'show', '--format=%H%x00%gs', ref, '--').split(/\r?\n/).at(-1)
  } catch {
    // The reflog may be disabled or no longer available in this clone.
  }
  const [created, subject] = oldest?.split('\0') ?? []
  const from = subject?.startsWith(prefix) ? subject.slice(prefix.length) : undefined
  // Checking out an existing remote feature creates a local ref at its tip, not its fork.
  const trackingCopy =
    from &&
    refs.some(
      (b) =>
        b.remote &&
        (from === b.ref || from === b.name) &&
        b.name.slice(b.name.indexOf('/') + 1) === target.name,
    )
  const creation =
    created && from && !trackingCopy && ancestor(root, created, target.oid)
      ? { oid: created, base: from, method: 'created' as const }
      : undefined
  // A creation record can predate a merge from the base branch. Only move
  // forward along the target's own history. Never count the mainline tip
  // itself as the base unless Git proves it is present in the target.
  const available = refs.filter(
    (b) => b.ref !== ref && !(b.remote && b.name.slice(b.name.indexOf('/') + 1) === target.name),
  )
  const byRef = new Map(available.map((b) => [b.ref, b]))
  const source = available.find((b) => b.ref === from || b.name === from)
  const candidates = [
    source,
    byRef.get(target.upstream),
    available.find((b) => b.defaultBase),
    ...['trunk', 'main', 'master'].flatMap((name) => [
      byRef.get('refs/remotes/origin/' + name),
      byRef.get('refs/heads/' + name),
    ]),
  ]
  let inferred: { oid: string; base: string; method: 'inferred' } | undefined
  for (const candidate of new Set(candidates)) {
    if (!candidate) continue
    let oid: string
    try {
      oid = line(root, 'merge-base', candidate.oid, target.oid)
    } catch (error: any) {
      if (error.status === 1) continue
      throw error
    }
    if (!inferred || (oid !== inferred.oid && ancestor(root, inferred.oid, oid)))
      inferred = { oid, base: candidate.ref, method: 'inferred' }
    // An explicitly named non-default parent (e.g. a stacked feature)
    // takes precedence over unrelated guesses about the integration branch.
    if (
      (candidate === source || candidate.ref === target.upstream) &&
      !/^(?:[^/]+\/)?(?:trunk|main|master)$/.test(candidate.name)
    )
      break
  }
  if (
    creation &&
    (!inferred || inferred.oid === creation.oid || !ancestor(root, creation.oid, inferred.oid))
  )
    return creation
  return inferred
}

export function branchPreview(root: string, target: string, host: string, manual?: string) {
  const start = branchStart(root, target, manual)
  if (!start) return null
  const tree = branchCheckout(identify(root, host), target, host)
  return {
    ...start,
    subject: line(root, 'log', '-1', '--format=%s', start.oid, '--').slice(0, 90),
    count: new Set(changedPaths(tree.root, start.oid)).size,
    root: tree.root,
  }
}
export type BranchPreview = NonNullable<ReturnType<typeof branchPreview>>

export function branchCheckout(project: ReturnType<typeof identify>, target: string, host: string) {
  const tree = worktrees(project).find((w) => w.branch && 'refs/heads/' + w.branch === target)
  check(tree, '目标分支已切换或工作树已移除。')
  const actual = identify(tree.root, host)
  check(
    actual.worktreeId === tree.worktreeId &&
      actual.repositoryId === project.repositoryId &&
      line(actual.root, 'symbolic-ref', '--quiet', 'HEAD') === target,
    '目标工作树与分支不匹配，请重新选择。',
  )
  return { root: actual.root, worktreeId: actual.worktreeId }
}

export function verifyBranch(root: string, target: string, worktreeId: string, host: string) {
  check(
    identify(root, host).worktreeId === worktreeId &&
      line(root, 'symbolic-ref', '--quiet', 'HEAD') === target,
    '目标工作树或分支已变化，操作已停止。',
  )
}

export function historyRefs(root: string) {
  return line(
    root,
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname)%00%(symref)',
    'refs/heads',
    'refs/remotes',
    'refs/tags',
  )
    .split('\n')
    .map((row) => row.split('\0'))
    .filter(([name, sym]) => name && !sym)
    .map(([name]) => name)
}

// Read only the requested target lines. Use the exact displayed text when
// the target is a worktree, index or synthetic comparison.
export function lineAuthors(
  root: string,
  p: string,
  text: string,
  ranges: { first: number; last: number }[],
  revision?: string,
) {
  safePath(root, p)
  check(typeof text === 'string' && Buffer.byteLength(text) <= maxSize, '文件过大，无法查询行作者。')
  const limit = lineCount(text)
  check(
    Array.isArray(ranges) &&
      ranges.length > 0 &&
      ranges.every(
        (r) =>
          r &&
          Number.isSafeInteger(r.first) &&
          Number.isSafeInteger(r.last) &&
          r.first >= 1 &&
          r.last >= r.first &&
          r.last <= limit,
      ),
    '请选择有效的代码行。',
  )
  const spans: { first: number; last: number }[] = []
  for (const { first, last } of [...ranges].sort((a, b) => a.first - b.first)) {
    const prev = spans.at(-1)
    if (prev && first <= prev.last + 1) prev.last = Math.max(prev.last, last)
    else spans.push({ first, last })
  }
  // A single git blame supports multiple -L arguments. Bound the command line on Windows.
  check(spans.length <= 1000, '选区过多，请分批查询行作者。')
  if (revision) check(/^[a-f0-9]{40,64}$/.test(revision), '无效的提交。')
  const groups: {
    first: number
    last: number
    oid: string
    author: string
    date: string
    summary: string
  }[] = []
  // Filter after blame so whitespace never creates extra -L arguments or changes line numbers.
  const lines = text.split('\n')
  function nonBlank(input: typeof groups) {
    const result: typeof groups = []
    for (const group of input) {
      let first = group.first
      for (let n = first; n <= group.last; n++) {
        if (lines[n - 1].trim()) continue
        if (first < n) result.push({ ...group, first, last: n - 1 })
        first = n + 1
      }
      if (first <= group.last) result.push({ ...group, first })
    }
    return result
  }
  if (!revision) {
    const head = line(root, 'rev-parse', '--revs-only', 'HEAD')
    if (!head || !line(root, '--literal-pathspecs', 'ls-tree', '--name-only', head, '--', p))
      return nonBlank(
        spans.map((s) => ({
          ...s,
          oid: '',
          author: '尚未提交',
          date: '',
          summary: '当前 HEAD 中没有此文件',
        })),
      )
  }
  const output = git(
    root,
    [
      'blame',
      '--line-porcelain',
      ...spans.flatMap((s) => ['-L', s.first + ',' + s.last]),
      ...(revision ? [revision] : ['--contents', '-']),
      '--',
      p,
    ],
    revision ? undefined : text,
  )
  let span = 0,
    row = spans[0].first
  for (const part of output.toString().split('\n')) {
    const header = /^([0-9a-f]{40,64}) \d+ (\d+)(?: \d+)?$/.exec(part)
    if (header) {
      check(span < spans.length && +header[2] === row, '行作者范围不匹配。')
      const oid = /^0+$/.test(header[1]) ? '' : header[1]
      const prev = groups.at(-1)
      if (prev?.oid === oid && prev.last + 1 === row) prev.last = row
      else
        groups.push({
          first: row,
          last: row,
          oid,
          author: oid ? '' : '未提交或与 HEAD 不同',
          summary: '',
          date: '',
        })
      if (row === spans[span].last) row = spans[++span]?.first
      else row++
      continue
    }
    const g = groups.at(-1)
    if (!g?.oid) continue
    if (part.startsWith('author ')) g.author = part.slice(7)
    if (part.startsWith('author-time '))
      g.date = new Date(Number(part.slice(12)) * 1000).toISOString().slice(0, 10)
    if (part.startsWith('summary ')) g.summary = part.slice(8)
  }
  check(span === spans.length, '无法完整解析行作者。')
  return nonBlank(groups)
}
