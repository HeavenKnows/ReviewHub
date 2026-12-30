const v = require('vscode'),
  fs = require('node:fs'),
  assert = require('node:assert/strict')
exports.run = async () => {
  const ext = v.extensions.getExtension('reviewhub-local.reviewhub')
  assert.ok(ext, 'ReviewHub absent')
  await ext.activate()
  const exec = v.commands.executeCommand
  const root = v.workspace.workspaceFolders[0].uri
  const doc = await v.workspace.openTextDocument(v.Uri.joinPath(root, 'main.ts'))
  await v.window.showTextDocument(doc)
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  await pause(400)
  await exec('reviewhub.switch')
  if (process.env.RH_MODEL_RESULT) {
    const configure = exec('reviewhub.configureAI')
    await pause(500)
    await exec('workbench.action.acceptSelectedQuickOpenItem')
    for (let i = 0; i < 30 && !fs.existsSync(process.env.RH_MODEL_RESULT); i++) await pause(150)
    assert.ok(fs.existsSync(process.env.RH_MODEL_RESULT), 'Model discovery did not run')
    await pause(300)
    await exec('workbench.action.quickOpenSelectNext')
    await exec('workbench.action.acceptSelectedQuickOpenItem')
    await pause(350)
    // Cancel at the effort picker to leave the fixture's project settings untouched.
    await exec('workbench.action.closeQuickOpen')
    await configure
  }
  await exec('reviewhub.source', { path: 'src/中文.ts' })
  assert.equal(v.window.activeTextEditor.document.uri.scheme, root.scheme)
  assert.ok(v.window.tabGroups.activeTabGroup.activeTab.input instanceof v.TabInputText)
  const authorEditor = v.window.activeTextEditor
  const initialSelections = authorEditor.selections
  authorEditor.selections = [new v.Selection(0, 0, 0, 2), new v.Selection(2, 0, 2, 2)]
  await exec('reviewhub.lineAuthors')
  assert.equal(v.window.activeTextEditor, authorEditor)
  assert.equal(authorEditor.selections.length, 2)
  await exec('reviewhub.clearAuthors')
  authorEditor.selections = initialSelections
  await exec('reviewhub.repository.focus')
  await pause(300)
  const pick = exec('reviewhub.findFile')
  await pause(400)
  await exec('workbench.action.acceptSelectedQuickOpenItem')
  await pick
  assert.ok(
    v.window.activeTextEditor.document.uri.path.endsWith('/.gitignore'),
    'Quick pick should open an out-of-scope file',
  )
  const reviewId = process.env.RH_TEST_REVIEW
  await exec('reviewhub.browse', { reviewId, path: 'tsconfig.json' })
  assert.ok(
    v.window.activeTextEditor.document.uri.path.endsWith('/tsconfig.json'),
    'Repository source did not open',
  )
  await exec('reviewhub.includeFile', { reviewId, path: 'tsconfig.json' })
  await v.window.showTextDocument(doc)
  const pos = new v.Position(0, 10)
  let defs = []
  for (let i = 0; i < 20 && !defs.some((d) => (d.uri || d.targetUri).path.endsWith('src/中文.ts')); i++) {
    await new Promise((done) => setTimeout(done, 450))
    defs = (await exec('vscode.executeDefinitionProvider', doc.uri, pos)) || []
  }
  assert.ok(
    defs.some((d) => (d.uri || d.targetUri).path.endsWith('src/中文.ts')),
    'Missing definition ' + JSON.stringify(defs),
  )
  const refs = await exec('vscode.executeReferenceProvider', doc.uri, pos)
  assert.ok(refs.length >= 2, 'Missing references')
  const codeColumn = v.window.activeTextEditor.viewColumn
  await exec('reviewhub.status', { id: process.env.RH_TEST_TASK })
  await pause(500)
  assert.match(v.window.tabGroups.activeTabGroup.activeTab.label, /^修复详情 · /)
  const panelColumn = v.window.tabGroups.activeTabGroup.viewColumn
  assert.notEqual(panelColumn, codeColumn)
  await exec('reviewhub.inspectFixes')
  await pause(350)
  const inspection = v.window.tabGroups.activeTabGroup
  assert.equal(inspection.viewColumn, codeColumn)
  assert.ok(inspection.activeTab.input instanceof v.TabInputWebview)
  assert.equal(inspection.activeTab.label, '修复验收 · 中文.ts')
  // Return to the native editor to exercise the inline next-fix command too.
  await exec('workbench.action.closeActiveEditor')
  await pause(250)
  await exec('reviewhub.nextFix', { id: process.env.RH_TEST_COMMENT })
  assert.equal(v.window.activeTextEditor.selection.start.line, 1)
  await exec('reviewhub.linkedDiff', { id: process.env.RH_TEST_EXTRA })
  await pause(300)
  assert.ok(v.window.tabGroups.activeTabGroup.activeTab.input instanceof v.TabInputWebview)
  await exec('workbench.action.closeActiveEditor')
  for (let i = 0; i < 30 && v.window.activeTextEditor?.viewColumn !== codeColumn; i++) await pause(100)
  await exec('reviewhub.comments', { id: process.env.RH_TEST_EXTRA })
  await exec('reviewhub.resolveNext', { id: process.env.RH_TEST_EXTRA })
  // Cursor can publish the text selection before restoring the tab group after the webview closes.
  for (let i = 0; i < 30 && v.window.activeTextEditor?.viewColumn !== codeColumn; i++) await pause(100)
  const ed = v.window.activeTextEditor
  assert.equal(ed.viewColumn, codeColumn)
  assert.match(
    v.window.tabGroups.all.find((g) => g.viewColumn === panelColumn).activeTab.label,
    /^修复详情 · /,
  )
  assert.equal(ed.document.getText(ed.selection), '😀中文')
  const inline = () => v.workspace.textDocuments.filter((d) => d.uri.scheme === 'comment')
  for (let i = 0; i < 30 && !inline().some((d) => !d.uri.authority); i++) await pause(100)
  await pause(350)
  const beforeReply = inline().map((d) => [d.uri.toString(), d.getText()])
  await exec('type', { text: '行内回复' })
  await pause(200)
  assert.ok(
    inline().some((d) => d.getText() === '行内回复'),
    'Reopening must focus the inline reply editor ' +
      JSON.stringify({ beforeReply, docs: inline().map((d) => d.getText()), dirty: ed.document.isDirty }),
  )
  await exec('editor.action.submitComment')
  await pause(700)
  await exec('reviewhub.edit', { id: process.env.RH_TEST_COMMENT })
  await pause(600)
  assert.ok(
    inline().some((d) => d.getText() === '中文评论'),
    'Inline edit did not load the existing body',
  )
  await exec('type', { text: '补充' })
  await pause(200)
  await exec('editor.action.submitComment')
  await pause(700)
  await exec('reviewhub.collapseThreads')
  await exec('reviewhub.toggleThread')
  await exec('reviewhub.expandThreads')
  await exec('reviewhub.collapseThreads', 'escape')
  await pause(350)
  await exec('reviewhub.collapseThreads', 'escape')
  await pause(150)
  assert.ok(ed.selection.isEmpty, 'Esc should cancel the selection once discussions are collapsed')
  // Navigate back via a language-service reference to an already-open, unchanged file outside src.
  const outside = refs.find(
    (ref) => ref.uri.toString() === doc.uri.toString() && ref.range.start.line === 1,
  )
  assert.ok(outside, 'No external reference')
  const dest = await v.window.showTextDocument(outside.uri, { selection: outside.range })
  await pause(600)
  dest.selection = new v.Selection(0, 0, 0, 0)
  await exec('reviewhub.markRange')
  dest.selection = new v.Selection(1, 0, 1, 0)
  await exec('reviewhub.markRange')
  assert.equal(dest.selection.start.line, 0)
  assert.equal(dest.selection.end.line, 1)
  assert.equal(dest.selection.end.character, doc.lineAt(1).text.length)
  await exec('reviewhub.compose')
  await pause(500)
  const docs = () =>
    v.workspace.textDocuments.filter((d) => d.uri.scheme === 'comment' && d.uri.authority === 'reviewhub')
  const commentDoc = docs().at(-1)
  assert.ok(commentDoc, 'Native comment unavailable at jump destination')
  await exec('type', { text: '跳转评论' })
  await pause(250)
  assert.ok(
    docs().some((d) => d.getText() === '跳转评论'),
    JSON.stringify({
      count: docs().length,
      content: docs().map((d) => d.getText()),
      sourceDirty: dest.document.isDirty,
    }),
  )
  if (process.env.RH_MODEL_RESULT) {
    // The shortcut saves the draft and starts dispatch. Stop at the fixture's model picker.
    fs.writeFileSync(process.env.RH_MODEL_RESULT, '')
    await exec('reviewhub.submitFix')
    await pause(900)
    await exec('workbench.action.acceptSelectedQuickOpenItem')
    for (let i = 0; i < 25 && !fs.readFileSync(process.env.RH_MODEL_RESULT, 'utf8'); i++) await pause(150)
    assert.equal(
      fs.readFileSync(process.env.RH_MODEL_RESULT, 'utf8'),
      'ok',
      'Immediate fix did not start AI selection',
    )
    await exec('workbench.action.closeQuickOpen')
    await pause(300)
  } else {
    await exec('editor.action.submitComment')
    await pause(900)
  }
  await exec('reviewhub.source', { path: 'src/中文.ts' })
  if (process.env.RH_MODEL_RESULT) {
    const batch = exec('reviewhub.all', { kind: 'group' }, [
      { kind: 'comment', id: process.env.RH_TEST_COMMENT },
    ])
    await pause(300)
    await exec('workbench.action.closeQuickOpen')
    await batch
    fs.writeFileSync(process.env.RH_MODEL_RESULT, '')
    const single = exec('reviewhub.selected', { kind: 'comment', id: process.env.RH_TEST_COMMENT }, [
      { kind: 'file' },
    ])
    await pause(500)
    await exec('workbench.action.acceptSelectedQuickOpenItem')
    for (let i = 0; i < 25 && !fs.readFileSync(process.env.RH_MODEL_RESULT, 'utf8'); i++) await pause(150)
    assert.equal(
      fs.readFileSync(process.env.RH_MODEL_RESULT, 'utf8'),
      'ok',
      'Single row did not go straight to AI setup',
    )
    await exec('workbench.action.closeQuickOpen')
    await single
  }
  await exec('reviewhub.reviewed')
  await exec('reviewhub.unreviewed')
  await exec('reviewhub.reviewed')
  await exec('reviewhub.chat')
  await pause(300)
  assert.match(v.window.tabGroups.activeTabGroup.activeTab.label, /^修复详情/)
  await exec('reviewhub.questionHistory')
  await pause(400)
  assert.equal(v.window.tabGroups.activeTabGroup.activeTab.label, '问答详情')
  assert.equal(
    v.window.tabGroups.activeTabGroup.viewColumn,
    panelColumn,
    'Two detail panels should share the same group',
  )
  await exec('reviewhub.chat')
  await pause(350)
  const panels = v.window.tabGroups.all
    .flatMap((g) => g.tabs)
    .filter((tab) => tab.label.startsWith('修复详情 · '))
  assert.equal(panels.length, 1)
  await v.window.tabGroups.close(panels[0])
  await v.window.showTextDocument(ed.document, { viewColumn: codeColumn })
  // Switching the empty native composer must not pin a selection or create a discussion.
  const blank = { uri: ed.document.uri, range: new v.Range(1, 0, 1, 0) }
  await exec('reviewhub.askRange', { thread: blank, text: '   ' })
  assert.equal(blank.contextValue, 'newQuestion')
  await exec('reviewhub.commentsTab', blank)
  assert.equal(blank.contextValue, 'newComment')
  await exec('reviewhub.save', { thread: blank, text: '   ' })
  await exec('reviewhub.questionTab', blank)
  assert.equal(blank.contextValue, 'newQuestion')
  assert.equal(v.window.tabGroups.activeTabGroup.viewColumn, codeColumn)
  await exec('reviewhub.questionHistory')
  await pause(300)
  assert.equal(v.window.tabGroups.activeTabGroup.activeTab.label, '问答详情')
  await exec('reviewhub.source', { path: 'src/中文.ts' })
  assert.equal(v.window.activeTextEditor.viewColumn, codeColumn)
  await exec('reviewhub.ask', ed.document.uri)
  await pause(300)
  assert.equal(
    v.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.label === '问答详情 · 中文.ts').length,
    1,
  )
  await exec('workbench.action.closeActiveEditor')
  await exec('reviewhub.source', { path: 'src/中文.ts' })
  await exec('reviewhub.diff')
  const activeTab = () => v.window.tabGroups.activeTabGroup.activeTab
  for (let n = 0; n < 30 && !(activeTab()?.input instanceof v.TabInputWebview); n++) await pause(100)
  const diffTab = activeTab()
  assert.ok(diffTab?.input instanceof v.TabInputWebview, 'No review Diff panel')
  assert.ok(diffTab.input.viewType.endsWith('reviewhub.diff'), diffTab.input.viewType)
  assert.equal(diffTab.label, '审查 · 中文.ts')
  await exec('workbench.action.closeActiveEditor')
  // Multi-select starts without a focused row. Skip the whole-repository choice.
  const moduleReview = exec('reviewhub.module')
  await pause(800)
  await exec('workbench.action.quickOpenSelectNext')
  await exec('workbench.action.quickOpenSelectNext')
  await exec('workbench.action.quickPickManyToggle')
  await exec('workbench.action.quickOpenSelectNext')
  await exec('workbench.action.quickOpenSelectNext')
  await exec('workbench.action.quickPickManyToggle')
  await exec('workbench.action.acceptSelectedQuickOpenItem')
  await pause(450)
  await exec('workbench.action.acceptSelectedQuickOpenItem')
  await moduleReview
  fs.writeFileSync(
    process.env.RH_TEST_RESULT,
    JSON.stringify({
      app: v.env.appName,
      vscode: v.version,
      extension: ext.packageJSON.version,
      host: process.platform,
      remote: v.env.remoteName || 'local',
      definitions: defs.length,
      references: refs.length,
      selection: '😀中文',
      diff: true,
      askPanel: true,
      taskAndCodeColumns: true,
      modulePicker: true,
    }),
  )
}
