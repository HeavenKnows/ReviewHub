const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const fixture = require('./fixture.cjs')
const { render } = require('../src/markdown.js')

test('Conversation Markdown supports tables, lists, nested blocks, code and local citations without active content', () => {
  const html = render(
    [
      '## 调用链',
      '',
      '1. **入口**',
      '2. `src/中文.cpp:12`',
      '',
      '| 方法 | 建议 |',
      '| --- | --- |',
      '| move | 保留 |',
      '',
      '> 引用',
      '',
      '```ts',
      'if (a < b) return',
      '```',
      '',
      '[跳转](src/a.ts#L16)  ![test](https://invalid.example/secret.png)',
      '<script>test()</script><img src=x onerror="test()">',
      '[action](command:reviewhub.submitFix) [external](https://example.com)',
      '`../escape:22`',
    ].join('\n'),
  )
  for (const token of [
    '<h2>',
    '<ol>',
    '<strong>',
    '<table>',
    '<blockquote>',
    '<pre>',
    'a &lt; b',
    'data-line="12"',
    'data-path="src/a.ts"',
  ])
    assert.ok(html.includes(token), token)
  assert.equal(html.match(/<button/g).length, 2)
  assert.doesNotMatch(html, /<(?:script|img|a)\b| href=| src="https:/i)
})

test('Native tab commands are isolated from the AI body and leave the review untouched', (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const outfile = path.join(f.dir, 'tabs.cjs')
  const stub = path.join(f.dir, 'vscode.cjs')
  fs.writeFileSync(
    stub,
    'exports.MarkdownString=class {constructor(value){this.value=value}};exports.CommentMode={Preview:0,Editing:1}',
  )
  require('esbuild').buildSync({
    entryPoints: ['src/threadTabs.ts'],
    platform: 'node',
    bundle: true,
    alias: { vscode: stub },
    outfile,
  })
  const { ThreadTabs } = require(outfile)
  const source = { path: 'test.ts', text: 'foo()', line: 3, end: 3 }
  const turn = { source, question: '上下文？', answer: '**答案** [test](command:reviewhub.resolve)' }
  const record = { turns: [turn] }
  const tabs = new ThreadTabs({ history: () => record })
  const thread = {}
  const tab = tabs.bind(thread, source)
  tabs.questionsTab(thread, tab)
  assert.equal(thread.contextValue, 'questions')
  assert.equal(thread.comments.length, 4)
  assert.deepEqual(thread.comments[0].body.isTrusted, { enabledCommands: ['reviewhub.historyTab'] })
  assert.match(thread.comments[0].body.value, /评论 0.*问答 1/)
  assert.equal(thread.comments[2].body.isTrusted, undefined)
  assert.equal(tabs.findEditor(thread.comments.at(-1)), thread)
  assert.equal(tabs.lookup(tab.token), thread)
  tabs.emptyComments(thread, tab)
  assert.equal(thread.contextValue, 'newComment')
  assert.equal(thread.comments.length, 1)
  assert.equal(thread.canReply, true)
  tabs.questionsTab(thread, tab)
  record.pending = { question: '再问', message: '正在查阅仓库…' }
  tabs.refresh(source)
  assert.equal(thread.comments.at(-1).body, '正在查阅仓库…')
  assert.match(thread.comments[0].body.value, /停止/)
  let disposed = false
  thread.dispose = () => {
    disposed = true
  }
  record.turns = []
  tabs.refresh()
  assert.equal(disposed, false, 'Keep an in-flight question')
  delete record.pending
  const saved = { comments: [] }
  tabs.bind(saved, source, { replies: [] })
  tabs.refresh()
  assert.equal(disposed, true)
  assert.equal(tabs.lookup(tab.token), undefined)
  assert.ok(tabs.get(saved), 'Clearing QA must not dispose saved comments')
})
