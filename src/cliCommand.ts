import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { AI } from './providers'

// npm on Windows installs a .cmd wrapper. Invoke the package's JS entry point
// with Node directly so model IDs and JSON schemas never go through cmd.exe.
export function cliCommand(provider: AI['provider'], executable: string) {
  const direct = { command: executable, prefix: [] as string[] }
  if (provider !== 'codebuddy') return direct
  const node = process.versions.electron ? 'node' : process.execPath
  if (path.isAbsolute(executable) && /\.[cm]?js$/i.test(executable))
    return { command: node, prefix: [executable] }
  if (process.platform !== 'win32' || /\.exe$/i.test(executable)) return direct
  const dirs = path.isAbsolute(executable)
    ? [path.dirname(executable)]
    : (process.env.PATH || '').split(path.delimiter).filter((dir) => path.isAbsolute(dir))
  const name = path.basename(executable).replace(/\.cmd$/i, '')
  for (const dir of dirs) {
    if (!/\.cmd$/i.test(executable) && existsSync(path.join(dir, name + '.exe')))
      return { command: path.join(dir, name + '.exe'), prefix: [] as string[] }
    if (!existsSync(path.join(dir, name + '.cmd'))) continue
    const root = path.join(dir, 'node_modules', '@tencent-ai', 'codebuddy-code')
    try {
      const { bin } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
      const entry = typeof bin === 'string' ? bin : bin.codebuddy
      const file = path.resolve(root, entry)
      if (file.startsWith(root + path.sep) && /\.[cm]?js$/i.test(file) && existsSync(file))
        return { command: node, prefix: [file] }
    } catch {}
    return direct
  }
  return direct
}
