import * as v from 'vscode'
import type { Bounds } from './sourcePreview'

// Prefer exact document symbols when an editor already has the matching version.
// Avoid opening every file or waiting on a language server during dispatch.
export async function functionsIn(doc: v.TextDocument) {
  const version = doc.version
  const result: Bounds[] = []
  try {
    const symbols = await Promise.race([
      v.commands.executeCommand<v.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', doc.uri),
      new Promise<undefined>((resolve) => setTimeout(resolve, 300)),
    ])
    if (doc.version !== version) return result
    function collect(symbol: v.DocumentSymbol) {
      if (
        symbol.range &&
        [v.SymbolKind.Function, v.SymbolKind.Method, v.SymbolKind.Constructor].includes(symbol.kind)
      ) {
        const { start, end } = symbol.range
        result.push({ first: start.line, last: end.line - Number(end.character === 0) })
      }
      symbol.children?.forEach(collect)
    }
    symbols?.forEach(collect)
  } catch {}
  return result.sort((a, b) => a.last - a.first - (b.last - b.first))
}
