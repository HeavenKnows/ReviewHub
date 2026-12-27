import path from 'node:path'
import { z } from 'zod'
import { relativePath } from './model'

const extension = (p: string) => path.posix.extname(p).toLowerCase()
const rules = z.strictObject({
  extensions: z.array(
    z.string().refine((s) => !s || (s.startsWith('.') && !s.includes('/') && extension('x' + s) === s)),
  ),
  directories: z.array(relativePath),
  files: z.array(relativePath).optional(),
})
export type Exclusions = z.infer<typeof rules>
export function normalizeExclusions(input: unknown) {
  const parsed = rules.parse(input)
  if (!parsed.extensions.length && !parsed.directories.length && !parsed.files?.length) return undefined
  return {
    extensions: [...new Set(parsed.extensions)].sort(),
    directories: [...new Set(parsed.directories)].sort(),
    ...(parsed.files?.length ? { files: [...new Set(parsed.files)].sort() } : {}),
  }
}

export function exclusionFilter(rules?: Exclusions) {
  const types = new Set(rules?.extensions)
  const dirs = new Set(rules?.directories)
  const files = new Set(rules?.files)
  return (p: string, directory = false) => {
    if (!directory && files.has(p)) return true
    if (!directory && types.size && types.has(extension(p))) return true
    if (!dirs.size) return false
    if (directory && dirs.has(p)) return true
    for (let i = p.indexOf('/'); i >= 0; i = p.indexOf('/', i + 1)) if (dirs.has(p.slice(0, i))) return true
    return false
  }
}

export function exclusionChoices(
  paths: Iterable<{ path: string }>,
  selected?: Exclusions,
  missingModules: string[] = [],
) {
  const files = new Map<string, number>()
  const types = new Map<string, number>()
  const dirs = new Map<string, number>()
  for (const directory of missingModules) dirs.set(directory, 0)
  for (const { path: p } of paths) {
    files.set(p, 1)
    const suffix = extension(p)
    types.set(suffix, (types.get(suffix) ?? 0) + 1)
    for (let i = p.indexOf('/'); i >= 0; i = p.indexOf('/', i + 1)) {
      const dir = p.slice(0, i)
      dirs.set(dir, (dirs.get(dir) ?? 0) + 1)
    }
  }
  function options(counts: Map<string, number>, existing: string[] = []) {
    const picked = new Set(existing)
    for (const value of picked) if (!counts.has(value)) counts.set(value, 0)
    return [...counts]
      .map(([value, count]) => ({ value, count, picked: picked.has(value) }))
      .sort((a, b) => Number(b.picked) - Number(a.picked) || a.value.localeCompare(b.value))
  }
  return {
    extensions: options(types, selected?.extensions),
    directories: options(dirs, selected?.directories),
    files: options(files, selected?.files),
  }
}
export const extensionLabel = (value: string) => (value ? '*' + value : '无扩展名')
