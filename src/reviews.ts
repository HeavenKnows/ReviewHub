import path from 'node:path'
import fs from 'node:fs'
import { fillSizes } from './size'
import { exclusionChoices, exclusionFilter, normalizeExclusions } from './exclusions'
import { Store } from './store'
import * as git from './git'
import { expandSubmodules } from './submodules'
import {
  Review,
  MergeOverride,
  Scope,
  Snapshot,
  Comment,
  type AddComment,
  check,
  scope,
  now,
  uid,
  differences,
  fingerprint,
  last,
  relativePath,
  removableScope,
  checkout,
  frozen,
  active,
} from './model'
import { anchor, relocate } from './anchors'

function inProject(r: Review, p: string) {
  const sub = r.submodules?.find((m) => p.startsWith(m.path + '/'))
  if (!sub) return git.isSource(r.root, p)
  const dir = git.submoduleRoot(r.root, sub.path)
  return !!dir && git.isSource(dir, p.slice(sub.path.length + 1))
}
function explicit(r: Review) {
  return r.scopes.filter((s) => s.kind === 'file').map((s) => s.path!)
}
function validate(root: string, scopes: Scope[], snapshot?: Snapshot) {
  // A frozen review may contain paths that no longer exist in the current checkout.
  const directories = new Set<string>()
  if (snapshot && scopes.some((s) => s.kind === 'directory')) {
    for (const [path, entry] of Object.entries(snapshot.files)) {
      if (entry.skip) continue
      for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1))
        directories.add(path.slice(0, i))
    }
  }
  for (const s of scopes) {
    scope.parse(s)
    if (snapshot) {
      const p = relativePath.parse(s.path)
      const file = snapshot.files[p]
      check(
        s.kind === 'directory' ? directories.has(p) : s.kind === 'file' && file && !file.skip,
        '请从目标快照中选择可读文件或目录。',
      )
    } else if (s.kind === 'directory' || s.kind === 'file') {
      git.safePath(root, relativePath.parse(s.path))
    }
  }
}
export class BranchUnavailable extends Error {}
export class Reviews extends Store {
  list(repo?: string) {
    const id = repo ? git.identify(repo, this.host).worktreeId : undefined
    return this.db
      .prepare('SELECT data FROM reviews ' + (id ? 'WHERE worktree=? ' : '') + 'ORDER BY rowid DESC')
      .all(...(id ? [id] : []))
      .map((row) => {
        const { id, title, status, root, worktreeId, updatedAt } = JSON.parse(String(row.data))
        return { id, title, status, root, worktreeId, updatedAt }
      })
  }
  resetReview(id: string, updatedAt: string) {
    const r = this.review(id)
    this.verify(r)
    check(r.updatedAt === updatedAt, '审查已更新，请刷新后重新确认重置。')
    check(!this.tasks(id).some(active), '请先停止初审或修复，再重置审查。')
    this.sourceRoot(r)
    let next: Review
    if (!r.readOnly || r.scopes[0]?.kind === 'staged') {
      // Like a new module or working review, take today's HEAD and index/worktree.
      next = this.create(r.root, r.title, r.readOnly ? [{ kind: 'staged' }] : r.scopes)
      next.scopes = r.scopes
      next.exclusions = r.exclusions
    } else {
      // Preserve pinned commit pairs, merge decisions and the chosen branch base.
      next = {
        ...r,
        id: uid(),
        status: 'active',
        createdAt: now(),
        comments: [],
        reviewed: Object.create(null),
        files: [],
      }
      delete next.repairedPaths
      if (next.branch?.checkout) {
        const target = this.live(next, 'initial')
        next.initial = this.saveSnapshot(target)
      }
      next.current = next.initial
    }
    this.update(next, this.snap(next.current))
    const state = this.state(next.id, true)
    const removed = this.deleteReview(id)
    return { state, removed }
  }
  deleteReview(id: string) {
    const r = this.review(id)
    this.verify(r)
    const tasks = this.tasks(id)
    check(!tasks.some(active), '请先完成或取消该审查的进行中、已中断和排队任务。')
    this.db.prepare('DELETE FROM reviews WHERE id=?').run(id)
    const keep = new Set<string>()
    for (const { data } of this.db.prepare('SELECT data FROM reviews').iterate()) {
      const other: Review = JSON.parse(String(data))
      for (const key of [other.base, other.initial, other.current]) keep.add(key)
      for (const comment of other.comments) for (const a of comment.anchors) keep.add(a.snapshot)
      for (const mark of Object.values(other.reviewed)) keep.add(mark.snapshot)
    }
    for (const task of this.tasks()) {
      keep.add(task.payload.beforeSnapshotId)
      if (task.after) keep.add(task.after)
    }
    const remove = this.db.prepare('DELETE FROM snapshots WHERE id=?')
    for (const row of this.db.prepare('SELECT id FROM snapshots').all()) {
      if (!keep.has(String(row.id))) remove.run(row.id)
    }
    this.db.exec(`DELETE FROM blobs WHERE hash NOT IN (
      SELECT json_extract(f.value,'$.hash') FROM snapshots s,json_each(s.data,'$.files') f
      UNION ALL SELECT json_extract(o.value,'$.beforeHash') FROM reviews r,json_each(r.data,'$.overrides') o
      UNION ALL SELECT json_extract(o.value,'$.afterHash') FROM reviews r,json_each(r.data,'$.overrides') o
    )`)
    return tasks.map((t) => t.id)
  }
  // Remove private execution files only after the database has committed.
  cleanupPackages(ids: string[]) {
    const leftovers: string[] = []
    for (const id of ids) {
      if (!/^[a-f0-9-]{36}$/.test(id)) continue
      const dir = path.join(this.home, 'tasks', id)
      try {
        fs.rmSync(dir, { force: true, recursive: true })
      } catch {
        leftovers.push(dir)
      }
    }
    return { leftovers }
  }
  verify(r: Review) {
    check(git.identify(r.root, this.host).worktreeId === r.worktreeId, 'Wrong host or worktree')
  }
  sourceRoot(r: Review) {
    const tree = r.branch?.checkout
    if (tree) {
      try {
        git.verifyBranch(tree.root, r.branch!.target, tree.worktreeId, this.host)
      } catch {
        throw new BranchUnavailable('目标工作树不可用或已切换分支，已保留上次快照。请恢复原工作树后刷新。')
      }
    }
    return checkout(r).root
  }
  // Read the worktree without holding SQLite's writer lock. Keep only content
  // missing from the immutable current snapshot, then merge into a freshly read review.
  prepareLive(id: string, reason: string) {
    const initial = this.review(id)
    const known = new Set(
      Object.values(this.cachedSnapshot(initial.current).files)
        .filter((f) => !f.skip)
        .map((f) => f.hash),
    )
    const additions = new Map<string, string>()
    let base: Snapshot | undefined
    const captured = this.live(
      initial,
      reason,
      (hash, text) => {
        if (!known.has(hash)) additions.set(hash, text)
      },
      (snapshot) => {
        base = snapshot
        return initial.base
      },
    )
    return (latest: Review) => {
      if (
        latest.current !== initial.current ||
        latest.base !== initial.base ||
        JSON.stringify(latest.scopes) !== JSON.stringify(initial.scopes) ||
        this.sourceRoot(latest) !== checkout(initial).root
      )
        return this.live(latest, reason)
      for (const [h, text] of additions) this.put(h, text)
      if (base) latest.base = this.saveSnapshot(base)
      latest.submodules = initial.submodules
      return captured
    }
  }
  live(
    r: Review,
    reason: string,
    put: git.Put = this.put,
    saveBase: (s: Snapshot) => string = (s) => this.saveSnapshot(s),
  ) {
    this.verify(r)
    const root = this.sourceRoot(r)
    const s = git.disk(
      root,
      reason,
      put,
      explicit(r),
      undefined,
      r.branch?.checkout ? r.scopes[0].base : undefined,
    )
    check(s.complete, 'Incomplete snapshot. Files changed during capture. Retry.')
    if (r.submodules || Object.values(s.files).some((e) => e.mode === '160000')) {
      const base = this.snap(r.base)
      const { modules, grew } = expandSubmodules(root, base, s, r.scopes, true, put)
      if (!r.readOnly || r.branch?.checkout) {
        r.submodules = modules
        if (grew) r.base = saveBase({ ...base, id: uid() })
      }
    }
    if (r.branch?.checkout) this.sourceRoot(r)
    return s
  }
  create(
    repo: string,
    title: string,
    scopes: Scope[],
    start?: NonNullable<ReturnType<typeof git.branchStart>>,
  ) {
    const identity = git.identify(repo, this.host),
      root = identity.root
    check(scopes.length, 'Choose a scope')
    validate(root, scopes)
    const special = scopes.find((s) => ['staged', 'commit', 'branch'].includes(s.kind))
    const branch: Review['branch'] =
      special?.kind === 'branch' &&
      scopes.length === 1 &&
      special.mergeBase &&
      special.base &&
      special.target
        ? {
            base: start?.base ?? special.base,
            target: special.target,
            ...(start
              ? { method: start.method, checkout: git.branchCheckout(identity, special.target, this.host) }
              : {}),
          }
        : undefined
    const overrides: MergeOverride[] = []
    const links = new Map<string, git.Comparison[]>()
    let base: Snapshot, target: Snapshot
    if (branch?.checkout && start) {
      base = git.tree(root, start.oid, this.put)
      target = git.disk(branch.checkout.root, 'branch', this.put, [], undefined, start.oid)
      check(target.head, '目标分支还没有提交。')
      scopes = [{ kind: 'branch', base: start.oid, target: target.head, mergeBase: true }]
    } else if (special && special.kind !== 'staged') {
      check(
        scopes.every((s) => s.kind === 'commit' || s.kind === 'branch'),
        '只能合并提交或分支对比。',
      )
      const pairs = git.orderComparisons(
        root,
        scopes.map((s) => {
          const a = git.resolveOid(root, s.base!)
          const target = git.resolveOid(root, s.target!)
          return { ...s, base: s.mergeBase ? git.mergeBase(root, a, target) : a, target }
        }),
      )
      scopes = pairs
      target =
        pairs.length > 1
          ? git.combinedTree(root, pairs, this.put, overrides, links)
          : git.tree(root, pairs[0].target, this.put)
      base = git.tree(root, pairs[0].base, this.put)
    } else {
      check(!special || scopes.length === 1, '暂存区需要单独审查。')
      base = git.committed(root, this.put)
      target = special
        ? git.tree(root, base.head, this.put, true)
        : git.disk(
            root,
            'initial',
            this.put,
            scopes.filter((s) => s.kind === 'file').map((s) => s.path!),
          )
    }
    check(target.complete, 'Incomplete snapshot. Retry.')
    const { modules } = expandSubmodules(
      branch?.checkout?.root ?? root,
      base,
      target,
      scopes,
      !special || !!branch?.checkout,
      this.put,
      overrides,
      links,
    )
    if (branch?.checkout)
      git.verifyBranch(branch.checkout.root, branch.target, branch.checkout.worktreeId, this.host)
    const r: Review = {
      ...identity,
      ...(branch ? { branch } : {}),
      ...(modules ? { submodules: modules } : {}),
      ...(overrides.length ? { overrides } : {}),
      id: uid(),
      createdAt: now(),
      updatedAt: now(),
      status: 'active',
      title: title || 'Code review',
      scopes,
      initialScopes: structuredClone(scopes),
      base: this.saveSnapshot(base),
      initial: this.saveSnapshot(target),
      current: target.id,
      readOnly: !!special,
      files: [],
      comments: [],
      reviewed: Object.create(null),
    }
    this.update(r, target)
    return r
  }
  private *candidates(r: Review, base: Snapshot, s: Snapshot) {
    const changed = differences(base, s, s.branchPaths)
    const changes = new Map(changed.map((c) => [c.path, c]))
    const includeDiff = r.scopes.some((o) => !['directory', 'file', 'repository'].includes(o.kind))
    const paths = new Set([...Object.keys(s.files), ...changes.keys()])
    const modulePaths = new Set(r.submodules?.map((m) => m.path))
    const repaired = new Set(r.repairedPaths)
    for (const path of paths) {
      if (modulePaths.has(path)) continue
      const f = s.files[path] || base.files[path],
        change = changes.get(path)
      const requested = r.scopes.some(
        (o) => o.kind === 'file' && (o.path === path || o.path === change?.from),
      )
      if (
        !requested &&
        !repaired.has(path) &&
        !(includeDiff && change) &&
        !r.scopes.some(
          (o) => o.kind === 'repository' || (o.kind === 'directory' && path.startsWith(o.path + '/')),
        )
      )
        continue
      if (!requested && f?.skip === 'dependency/generated') continue
      yield {
        ...(change || { path, status: 'unchanged' as const }),
        skip: f?.mode === '120000' ? 'symlink' : f?.skip,
      }
    }
  }
  exclusionOptions(id: string) {
    const r = this.review(id)
    // Include hidden paths when replacing one set of filters with another.
    const paths = r.exclusions ? this.candidates(r, this.snap(r.base), this.snap(r.current)) : r.files
    return exclusionChoices(
      paths,
      r.exclusions,
      r.submodules?.filter((m) => m.note).map((m) => m.path),
    )
  }
  update(r: Review, s: Snapshot) {
    if (r.branch?.checkout && s.head) r.scopes[0].target = s.head
    const base = this.snap(r.base)
    const sizes = new Map(r.files.map((f) => [f.path, f.size]))
    const excluded = exclusionFilter(r.exclusions)
    r.files = []
    r.excludedCount = 0
    for (const file of this.candidates(r, base, s)) {
      const path = file.path
      if (excluded(path)) {
        r.excludedCount++
        continue
      }
      const prev = r.reviewed[path]
      r.files.push({
        ...file,
        contentHash: s.files[path]?.hash,
        progress: !prev
          ? 'unreviewed'
          : prev.hash === fingerprint(s.files[path])
            ? 'reviewed'
            : 'needs_rereview',
        size: sizes.get(path),
      })
    }
    r.files.sort((a, b) => a.path.localeCompare(b.path))
    const previous = s.id === r.current ? s : this.snap(r.current)
    fillSizes(r, base, s, this.blob, previous)
    if (s.id !== r.current) {
      for (const c of r.comments) {
        const a = last(c)
        if (a.status === 'historical') continue
        if (s.files[a.path]?.hash === a.contentHash && !['ambiguous', 'outdated'].includes(a.status))
          continue
        const next = relocate(a, s, this.blob, previous)
        if (
          next.status !== a.status ||
          next.path !== a.path ||
          next.contentHash !== a.contentHash ||
          JSON.stringify(next.candidates) !== JSON.stringify(a.candidates)
        )
          c.anchors.push(next)
      }
      r.current = this.saveSnapshot(s)
    }
    this.save(r)
  }
  // Reconstruct only missing gitlinks. Never replace an already frozen child
  // with a newer checkout, even when other modules need a retry.
  private retryModules(r: Review, s: Snapshot) {
    const retry = new Set(r.submodules?.filter((m) => m.note).map((m) => m.path))
    for (const file of r.files) if (file.skip === 'link/submodule') retry.add(file.path)
    if (!retry.size) return
    const base = this.snap(r.base)
    const links = new Map<string, git.Comparison[]>()
    const pairs = r.initialScopes.flatMap((p) =>
      p.base && p.target ? [{ base: p.base, target: p.target }] : [],
    )
    if (pairs.length > 1) git.childRanges(r.root, pairs, links)
    const marks: MergeOverride[] = []
    const { modules, grew } = expandSubmodules(
      r.root,
      base,
      s,
      r.scopes,
      false,
      this.put,
      marks,
      links,
      retry,
    )
    if (!modules) return
    r.submodules = [...(r.submodules ?? []).filter((m) => !retry.has(m.path)), ...modules]
    if (marks.length) r.overrides = [...(r.overrides ?? []), ...marks]
    if (grew) r.base = this.saveSnapshot({ ...base, id: uid() })
    s.id = uid()
  }
  refresh(r: Review) {
    const frozen = r.readOnly && !r.branch?.checkout
    const s = frozen ? this.snap(r.current) : this.live(r, 'refresh')
    if (frozen) this.retryModules(r, s)
    const current = this.snap(r.current)
    if (
      current.head === s.head &&
      JSON.stringify(current.branchPaths) === JSON.stringify(s.branchPaths) &&
      JSON.stringify(current.files) === JSON.stringify(s.files)
    )
      s.id = current.id
    this.update(r, s)
    return s
  }
  state(id: string, includeSources = false) {
    const r = this.review(id)
    if (r.branch?.checkout) {
      try {
        this.sourceRoot(r)
      } catch {
        r.branch.unavailable = true
      }
    }
    const snapshot = this.snap(r.current)
    const { head, files } = snapshot
    if (r.files.some((f) => !f.skip && !f.size))
      fillSizes(r, this.snap(r.base), snapshot, this.blob, snapshot)
    // Navigation can reach any supported repository source, even outside the review.
    const sources = includeSources ? Object.keys(files).filter((p) => !files[p].skip) : undefined
    const tasks = this.tasks(id)
    const disk = new Map<string, string>()
    function changedOnDisk(file: { path: string; fingerprint: string }) {
      if (!disk.has(file.path)) {
        try {
          disk.set(
            file.path,
            r.branch?.unavailable
              ? 'unavailable'
              : fingerprint(
                  git.workingEntry(checkout(r).root, file.path, () => {}, file.fingerprint.split(':')[0]),
                ),
          )
        } catch {
          disk.set(file.path, 'unavailable')
        }
      }
      return disk.get(file.path) !== file.fingerprint
    }
    for (const task of tasks)
      for (const proof of Object.values(task.evidence ?? {})) {
        const changed = proof.files.filter((f) =>
          r.readOnly ? changedOnDisk(f) : fingerprint(files[f.path]) !== f.fingerprint,
        )
        if (changed.length) {
          proof.stale = changed.map((f) => f.path)
          if (r.readOnly)
            proof.observed = changed.map((f) => ({ path: f.path, fingerprint: disk.get(f.path)! }))
        }
      }
    return { review: r, tasks, head, sources }
  }
  change(id: string, operation: string, args: any) {
    const r = this.review(id)
    this.verify(r)
    check(r.status === 'active', 'Review complete')
    if (operation === 'adjustBranch') {
      check(
        args.human === true && r.branch?.checkout && r.scopes[0]?.kind === 'branch',
        '请在进行中的分支工作树审查中调整基准。',
      )
      check(args.snapshot === r.current && args.previous === r.base, '审查已刷新，请重新选择基准。')
      check(!this.tasks(id).some(active), '请在修复任务结束后调整基准。')
      const tree = this.sourceRoot(r)
      const start = git.branchStart(r.root, r.branch.target, args.base)
      check(start && start.oid === args.start && tree === args.root, '分支基准或工作树已变化，请重新选择。')
      if (start.oid !== r.scopes[0].base) {
        const base = git.tree(tree, start.oid, this.put)
        r.base = this.saveSnapshot(base)
        r.scopes[0].base = start.oid
        // The left side changed, so cached line counts must be recomputed.
        for (const file of r.files) delete file.size
      }
      r.branch.base = start.base
      r.branch.method = start.method
      // A fresh snapshot ID also invalidates open pages when only the base changed.
      this.update(r, this.live(r, 'branch'))
      return r
    }
    if (operation === 'setExclusions') {
      check(args.human === true, 'Requires human review')
      check(JSON.stringify(args.previous) === JSON.stringify(r.exclusions), '排除规则已变化，请重新选择。')
      const next = normalizeExclusions(args.exclusions)
      if (JSON.stringify(next) === JSON.stringify(r.exclusions)) return r
      r.exclusions = next
      // Reproject the saved snapshot, including frozen comparisons. No live scan or new baseline.
      this.update(r, this.snap(r.current))
      return r
    }
    if (operation === 'addScope') {
      const snapshot = r.readOnly ? this.snap(r.current) : undefined
      validate(r.root, args.scopes, snapshot)
      for (const s of args.scopes as Scope[]) {
        check(
          ['directory', 'file', 'working', 'repository'].includes(s.kind),
          'Unsupported additional scope',
        )
        if (!r.scopes.some((o) => o.kind === s.kind && o.path === s.path)) r.scopes.push(s)
      }
      if (snapshot) {
        this.update(r, snapshot)
        return r
      }
    }
    if (operation === 'removeScope') {
      check(Number.isInteger(args.index) && r.scopes[args.index], 'Unknown scope')
      check(removableScope(r, r.scopes[args.index]), '原始对比范围不能移除。')
      r.scopes.splice(args.index, 1)
      if (r.readOnly) {
        this.update(r, this.snap(r.current))
        return r
      }
    }
    if (operation === 'reviewed' || operation === 'unreviewed') {
      const paths: unknown[] = args.paths ?? [args.path]
      check(Array.isArray(paths) && paths.length, '请选择审查文件。')
      if (args.snapshot !== r.current) {
        check(
          args.base === r.base && typeof args.snapshot === 'string',
          'File list changed. Refresh first.',
        )
        const previous = this.cachedSnapshot(args.snapshot)
        const current = this.cachedSnapshot(r.current)
        check(
          paths.every((value) => {
            const p = relativePath.parse(value)
            return fingerprint(previous.files[p]) === fingerprint(current.files[p])
          }),
          'File list changed. Refresh first.',
        )
      }
      const files = new Map(r.files.map((file) => [file.path, file]))
      const snapshot = operation === 'reviewed' ? this.cachedSnapshot(r.current) : undefined
      const root = snapshot && (!r.readOnly || r.branch?.checkout) ? this.sourceRoot(r) : undefined
      for (const value of new Set(paths)) {
        const p = relativePath.parse(value)
        const file = files.get(p)
        check(file && !file.skip, 'Unknown or skipped file')
        if (snapshot) {
          check(!root || git.stillMatches(root, p, snapshot.files[p]), 'File list changed. Refresh first.')
          r.reviewed[p] = { snapshot: snapshot.id, hash: fingerprint(snapshot.files[p]), at: now() }
          file.progress = 'reviewed'
        } else {
          delete r.reviewed[p]
          file.progress = 'unreviewed'
        }
      }
      this.save(r)
      return r
    }
    this.refresh(r)
    if (operation === 'complete') {
      check(!this.tasks(r.id).some(active), 'Finish or cancel active tasks first')
      check(
        args.confirm === true ||
          (r.comments.every((c) => c.status === 'resolved') &&
            r.files.every((f) => f.progress === 'reviewed')),
        'Unresolved comments or incomplete review. Confirm explicitly.',
      )
      r.status = 'complete'
    }
    if (operation === 'complete') this.save(r)
    return r
  }
  add(id: string, args: AddComment, worktree?: ReturnType<typeof git.identify>) {
    const r = this.review(id),
      p = relativePath.parse(args.path)
    if (worktree)
      check(
        worktree.worktreeId === r.worktreeId && worktree.root === r.root,
        'Request outside server worktree',
      )
    else this.verify(r)
    const previousUpdatedAt = r.updatedAt,
      snapshot = r.current
    check(r.status === 'active', 'Review complete')
    let s = this.cachedSnapshot(args.historical ? r.base : r.current)
    if (!r.readOnly && !args.historical) {
      const entry = s.files[p]
      // Reuse a verified snapshot for an unchanged target. Other paths are refreshed
      // independently by the file watcher, or before a managed write.
      if (
        !entry ||
        entry.hash !== args.hash ||
        entry.skip ||
        !inProject(r, p) ||
        !git.stillMatches(r.root, p, entry)
      ) {
        s = this.refresh(r)
      }
    }
    if (args.historical)
      check(
        r.files.some((f) => f.path === p || f.from === p),
        'Outside historical review',
      )
    check(
      s.files[p]?.hash === args.hash && !s.files[p].skip,
      'Changed, excluded or unavailable file. Refresh and retry.',
    )
    const a = anchor(s, p, this.blob(args.hash), args.range, args.version)
    if (args.historical) a.status = 'historical'
    const inside = r.files.some((f) => f.path === p)
    if (!args.historical && !inside && !exclusionFilter(r.exclusions)(p)) {
      r.scopes.push({ kind: 'file', path: p })
      this.update(r, s)
    }
    if (args.commentId) {
      check(!args.historical, 'Re-anchor on live source')
      const c = r.comments.find((c) => c.id === args.commentId)
      check(c, 'Unknown comment')
      c.anchors.push({ ...a, status: 'manual' })
      c.revision++
      c.status = 'draft'
      c.updatedAt = now()
      this.save(r)
      return { comment: c, review: r, previousUpdatedAt, incremental: false }
    }
    const c: Comment = {
      id: uid(),
      createdAt: now(),
      updatedAt: now(),
      anchors: [a],
      body: frozen.shape.body.parse(args.body),
      severity: frozen.shape.severity.parse(args.severity || 'note'),
      revision: 1,
      status: 'draft',
      replies: [],
    }
    r.comments.push(c)
    this.save(r)
    return { comment: c, review: r, previousUpdatedAt, incremental: inside && snapshot === r.current }
  }
  owner(id: string, reviewId?: string) {
    if (reviewId) {
      const r = this.review(reviewId)
      const c = r.comments.find((c) => c.id === id)
      check(c, 'Unknown comment')
      return { r, c }
    }
    const row = this.db
      .prepare(
        "SELECT reviews.id FROM reviews,json_each(reviews.data,'$.comments') c WHERE json_extract(c.value,'$.id')=?",
      )
      .get(id)
    check(row, 'Unknown comment')
    const r = this.review(String(row.id))
    return { r, c: r.comments.find((c) => c.id === id)! }
  }
  verifyAcceptance(
    id: string,
    reviewId: string,
    taskId: string,
    snapshot: string,
    confirmed: boolean,
    observed?: { path: string; fingerprint: string }[],
  ) {
    const { r, c } = this.owner(id, reviewId)
    check(
      r.current === snapshot && ['draft', 'ready_for_review'].includes(c.status),
      '验收版本已变化，请刷新后重试。',
    )
    const task = this.tasks(r.id)
      .reverse()
      .find((t) => t.payload.comments.some((x) => x.id === id))
    check(
      task?.id === taskId &&
        task.report?.comments.some((x) => x.commentId === id && x.revision === c.revision),
      '修复轮次已变化，请重新验收。',
    )
    const current = this.snap(r.readOnly && task.after ? task.after : r.current),
      proof = task.evidence?.[id]
    const files = proof?.files ?? [{ path: last(c).path, fingerprint: '' }]
    check(
      confirmed ||
        (proof &&
          !proof.warning &&
          c.status === 'ready_for_review' &&
          files.every((f) => fingerprint(current.files[f.path]) === f.fingerprint)),
      '请先检查最新代码并确认验收。',
    )
    const root = this.sourceRoot(r)
    for (const f of files)
      check(
        git.stillMatches(root, f.path, current.files[f.path]) ||
          (r.readOnly &&
            confirmed &&
            Array.isArray(observed) &&
            observed.some(
              (x) =>
                x.path === f.path &&
                x.fingerprint ===
                  fingerprint(git.workingEntry(root, f.path, () => {}, current.files[f.path]?.mode)),
            )),
        '文件已变化，请刷新快照后重新验收 · ' + f.path,
      )
  }
  comment(id: string, action: string, body?: string, human = false, revision?: number, reviewId?: string) {
    const { r, c } = this.owner(id, reviewId)
    const previousUpdatedAt = r.updatedAt
    if (action === 'get') return { comment: c, review: r, previousUpdatedAt }
    check(r.status === 'active', 'Review complete')
    check(revision === undefined || revision === c.revision, '评论已变化，请重新打开后编辑。')
    if (action === 'reply')
      c.replies.push({ at: now(), author: human ? 'human' : 'agent', body: frozen.shape.body.parse(body) })
    else {
      check(human, 'Requires human review')
      check(['edit', 'resolve', 'reopen'].includes(action), 'Unknown action')
      if (action === 'edit') c.body = frozen.shape.body.parse(body)
      c.revision++
      c.status = action === 'resolve' ? 'resolved' : 'draft'
    }
    c.updatedAt = now()
    this.save(r)
    return { comment: c, review: r, previousUpdatedAt }
  }
  relatedDiff(id: string, p: string, repairId: string) {
    const review = this.review(id)
    const task = this.task(repairId)
    const change = task.changes?.find((c) => c.path === p)
    check(task.reviewId === id && task.after && change, '该文件没有对应的修复。')
    const originalPath = change.from ?? p
    const old = this.cachedSnapshot(task.payload.beforeSnapshotId).files[originalPath]
    const live = git.workingEntry(this.sourceRoot(review), p, this.put, old?.mode)
    check(!old?.skip && !live?.skip, 'Unsupported content')
    const before = old ? this.blob(old.hash) : ''
    const after = live ? this.blob(live.hash) : ''
    return { related: true, originalPath, before, after, hunks: git.hunks(before, after) }
  }
  moduleView(id: string, p: string, plain = false) {
    const r = this.review(id)
    const file = r.files.find((f) => f.path === p)
    check(!r.readOnly && file && !file.skip, '该文件不在模块范围内。')
    // Keep the creation-time Git baseline, including local edits made before the first repair.
    const live = this.cachedSnapshot(r.current).files[p]
    const originalPath = file.from ?? p
    const base = this.cachedSnapshot(r.base).files[originalPath]
    const after = live ? this.blob(live.hash) : ''
    const before = base && !base.skip ? this.blob(base.hash) : ''
    const changed = !base?.skip && (before !== after || !live || !base || originalPath !== p)
    if (!changed || (plain && live))
      return { after, before: '', originalPath: p, hunks: [], moduleView: changed ? 'hidden' : 'plain' }
    return { before, after, originalPath, moduleView: 'working', hunks: git.hunks(before, after) }
  }
  compare(id: string, p: string, taskId?: string, sinceRepair = false, original = false) {
    const r = this.review(id),
      t = taskId ? this.task(taskId) : undefined
    check(!t || (t.reviewId === id && t.after), 'No result snapshot')
    const canToggle = !t && !!r.repairedPaths?.includes(p)
    check(!original || canToggle, '没有对应的修复前版本。')
    const change = (t ? t.changes : r.files)?.find((f) => f.path === p)
    check(
      sinceRepair
        ? t?.after && Object.values(t.evidence ?? {}).some((x) => x.files.some((f) => f.path === p))
        : change,
      'Outside review',
    )
    const a = this.cachedSnapshot(t ? (sinceRepair ? t.after! : t.payload.beforeSnapshotId) : r.base)
    const target = original ? r.initial : t && !sinceRepair ? t.after! : r.current
    // The working-tree overlay below must never change a cached review snapshot.
    const b = sinceRepair && r.readOnly ? this.snap(target) : this.cachedSnapshot(target)
    if (sinceRepair && r.readOnly) {
      const entry = git.workingEntry(this.sourceRoot(r), p, this.put, a.files[p]?.mode)
      if (entry) b.files[p] = entry
      else delete b.files[p]
    }
    const read = (s: Snapshot, p: string) => {
      const e = s.files[p]
      check(!e?.skip, 'Unsupported content')
      return e ? this.blob(e.hash) : ''
    }
    const originalPath = sinceRepair ? p : change?.from || p
    const before = read(a, originalPath),
      after = read(b, p)
    return {
      before,
      after,
      originalPath,
      ...(canToggle ? { repairView: original ? 'original' : 'repaired' } : {}),
      hunks: git.hunks(before, after),
      hash: b.files[p]?.hash,
    }
  }
}
