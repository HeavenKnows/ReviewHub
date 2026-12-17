import * as v from 'vscode'

// Reuse the other conversation's group, including when it currently has focus.
export function detailColumn() {
  return (
    v.window.tabGroups?.all.find((group) =>
      group.tabs.some(
        (tab) =>
          tab.input instanceof v.TabInputWebview &&
          /reviewhub\.(fixes|questions)$/.test(tab.input.viewType),
      ),
    )?.viewColumn ?? v.ViewColumn.Beside
  )
}
