import * as git from './git'
import { check, type MergeOverride, type Scope, type Snapshot } from './model'

export type Submodule = { path: string; from?: string; to?: string; note?: string; combined?: boolean }

// Store ordinary child entries under parent-relative names. A working review
// grows its sparse baseline only when another file first becomes relevant.
export function expandSubmodules(
  root: string,
  base: Snapshot,
  target: Snapshot,
  scopes: Scope[],
  live: boolean,
  put: git.Put,
  overrides: MergeOverride[] = [],
  ranges?: Map<string, git.Comparison[]>,
  retry?: Set<string>,
) {
  const names = new Set<string>()
  for (const snapshot of [base, target])
    for (const [name, entry] of Object.entries(snapshot.files)) if (entry.mode === '160000') names.add(name)
  if (!names.size) return { modules: undefined, grew: false }
  const baseline = new Map<string, string[]>()
  for (const p of Object.keys(base.files)) {
    for (let i = p.indexOf('/'); i >= 0; i = p.indexOf('/', i + 1)) {
      const dir = p.slice(0, i)
      if (!names.has(dir)) continue
      const paths = baseline.get(dir) ?? []
      paths.push(p.slice(i + 1))
      baseline.set(dir, paths)
      break
    }
  }
  const result: Submodule[] = []
  let grew = false
  const diff = scopes.some((s) => !['directory', 'file', 'repository'].includes(s.kind))
  for (const name of names) {
    if (retry && !retry.has(name)) continue
    const prefix = name + '/'
    const selected = scopes.filter(
      (s) =>
        s.kind === 'repository' ||
        s.path === name ||
        s.path?.startsWith(prefix) ||
        (s.kind === 'directory' && name.startsWith(s.path + '/')),
    )
    if (!diff && !selected.length) continue
    const left = base.files[name],
      right = target.files[name]
    if ((left && left.mode !== '160000') || (right && right.mode !== '160000')) continue
    const pairs = ranges?.get(name)
    const from = pairs?.[0].base ?? left?.hash
    const info: Submodule = { path: name, from, to: right?.hash }
    if (!live && from === info.to && !pairs?.length) continue
    result.push(info)
    const known = baseline.get(name) ?? []
    try {
      const dir = git.submoduleRoot(root, name)
      if (!dir) {
        if (known.length) throw Error('子模块工作树不可用，请恢复后刷新。')
        if (!live || from !== info.to || selected.length) info.note = '未初始化或工作树不可用'
        continue
      }
      if (live && right) info.to = right.hash = git.resolveOid(dir, 'HEAD')
      const to = info.to
      const only = new Set(known)
      const explicit = selected.filter((s) => s.kind === 'file').map((s) => s.path!.slice(prefix.length))
      if (from && to) {
        if (pairs) {
          for (const range of pairs)
            for (const p of git.changedPaths(dir, range.base, range.target)) only.add(p)
        } else if (live || from !== to) {
          for (const p of git.changedPaths(dir, from, live ? undefined : to)) {
            only.add(p)
            target.branchPaths?.push(prefix + p)
          }
        }
        if (selected.length) {
          for (const p of git.scopePaths(dir, false)) {
            const full = prefix + p
            if (
              selected.some(
                (s) =>
                  s.kind === 'repository' ||
                  s.path === full ||
                  (s.kind === 'directory' && full.startsWith(s.path + '/')),
              )
            )
              only.add(p)
          }
        }
      }
      const filter = from && to ? only : undefined
      const missing = filter && new Set([...filter].filter((p) => !base.files[prefix + p]))
      const before = git.tree(dir, from ?? null, put, false, missing)
      const localOverrides: MergeOverride[] = []
      const after =
        live && to
          ? git.disk(dir, target.reason, put, explicit, filter)
          : pairs && pairs.length > 1
            ? git.combinedTree(dir, pairs, put, localOverrides, undefined, filter)
            : git.tree(dir, to ?? null, put, false, filter)
      check(after.complete && (!live || !to || after.head === to), '子模块正在变化，请刷新。')
      if (!filter && target.branchPaths) {
        for (const p of new Set([...Object.keys(before.files), ...Object.keys(after.files)]))
          target.branchPaths.push(prefix + p)
      }
      if (pairs && pairs.length > 1) info.combined = true
      for (const mark of localOverrides) overrides.push({ ...mark, path: prefix + mark.path })
      for (const [p, e] of Object.entries(before.files)) {
        if (!base.files[prefix + p]) {
          base.files[prefix + p] = e
          grew = true
        }
      }
      for (const [p, e] of Object.entries(after.files)) target.files[prefix + p] = e
    } catch (e) {
      info.note = '无法读取子模块，请检查本地提交 · ' + (e instanceof Error ? e.message : String(e))
    }
    // Don't turn a temporary checkout failure into a mass deletion.
    if (info.note && known.length) throw Error(name + ' · ' + info.note)
  }
  return { modules: result.length ? result : undefined, grew }
}
