const p = require('../package.json')
const titles = {
  new: '新建审查',
  configureAI: '设置项目 AI 与模型',
  deleteReview: '删除审查',
  chat: '打开修复对话',
  report: '根据评论生成 CR 报告',
  manual: '手动派发评论',
  working: '审查工作树改动',
  module: '审查模块',
  files: '审查指定文件',
  add: '添加到当前审查',
  remove: '移除审查范围',
  switch: '切换审查',
  source: '打开完整源码',
  browse: '打开仓库文件',
  findFile: '查找仓库文件',
  includeFile: '加入审查范围',
  diff: '查看差异',
  reviewed: '标记为已审',
  unreviewed: '改回未审',
  submitFix: '提交评论并立即修复',
  applyEdit: '保存修改',
  fixEdit: '保存修改并立即修复',
  cancelEdit: '取消',
  commitReply: '回复',
  commitReplyFix: '回复并修复',
  replyFix: '回复并修复',
  comments: '查看评论',
  comment: '添加评论',
  markRange: '选取评论范围（起点或终点）',
  compose: '在选区写评论',
  toggleThread: '展开或折叠当前行评论',
  collapseThreads: '折叠文件内所有评论',
  expandThreads: '展开文件内所有评论',
  standard: '关联项目审查规范',
  inspect: '按规范进行 AI 初审',
  accept: '采纳 AI 问题',
  delete: '删除 AI 问题',
  ask: '问 AI',
  save: '保存评论',
  askRange: '问 AI（只读）',
  send: '保存并修复',
  reply: '回复',
  edit: '编辑评论',
  reanchor: '重新定位到选区',
  selected: '仅修复这条评论',
  all: '选择评论批量修复…',
  export: '导出任务',
  copy: '复制任务提示词',
  status: '查看任务状态',
  cancel: '取消任务',
  run: '运行排队中的 AI 任务',
  fix: '验收修复',
  resolve: '标记为已解决',
  reopen: '重新打开评论',
  refresh: '刷新快照',
  complete: '完成审查',
}
const command = (k) => 'reviewhub.' + k
const icons = {
  new: 'add',
  configureAI: 'settings-gear',
  chat: 'comment-discussion',
  report: 'notebook',
  deleteReview: 'trash',
  add: 'new-folder',
  findFile: 'search',
  includeFile: 'add',
  ask: 'sparkle',
  inspect: 'sparkle',
  standard: 'book',
  accept: 'check',
  edit: 'edit',
  delete: 'trash',
  refresh: 'refresh',
  all: 'send',
  reviewed: 'check',
  unreviewed: 'discard',
  diff: 'diff',
  resolve: 'check',
  reopen: 'discard',
  fix: 'diff',
  copy: 'copy',
  status: 'info',
  cancel: 'close',
  remove: 'close',
  selected: 'send',
  switch: 'list-selection',
}
const menu = (keys, when, group) =>
  keys.split(' ').map((k, i) => ({ command: command(k), when, group: group + '@' + i }))
p.activationEvents = ['onStartupFinished']
p.contributes = {
  commands: Object.entries(titles).map(([k, title]) => ({
    command: command(k),
    title,
    category: 'ReviewHub',
    icon: icons[k] ? '$(' + icons[k] + ')' : undefined,
  })),
  keybindings: [
    ...Object.entries({
      markRange: 'r',
      compose: 'c',
      toggleThread: 'm',
      expandThreads: ']',
      collapseThreads: '[',
    }).map(([name, key]) => ({
      command: command(name),
      key: 'ctrl+alt+' + key,
      mac: 'cmd+alt+' + key,
      when: 'editorTextFocus && reviewhub.canComment && !commentEditorFocused',
    })),
    ...[
      { key: 'enter', command: 'editor.action.submitComment' },
      { key: 'shift+enter', command: 'type', args: { text: '\n' } },
      {
        key: 'ctrl+enter',
        mac: 'cmd+enter',
        command: command('submitFix'),
        when: 'reviewhub.canAdd && !commentIsEmpty && (commentThreadIsEmpty || (commentThread == followable && !comment))',
      },
      {
        key: 'ctrl+enter',
        mac: 'cmd+enter',
        command: command('submitFix'),
        args: 'edit',
        when: 'reviewhub.canAdd && !commentIsEmpty && (comment == reviewhubEditing || comment == reviewhubReplyFix)',
      },
    ].map((binding) => ({
      ...binding,
      when:
        'commentEditorFocused && commentController == reviewhub && !isComposing && !suggestWidgetVisible' +
        (binding.when ? ' && ' + binding.when : ''),
    })),
  ],
  configuration: {
    title: 'ReviewHub',
    properties: Object.fromEntries(
      Object.entries({ node: 'node', codex: 'codex', claude: 'claude', dataDir: '' }).map(([k, v]) => [
        'reviewhub.' + k,
        {
          type: 'string',
          scope: 'machine',
          default: v,
          description: {
            node: '仓库所在机器的 Node.js 可执行文件路径',
            codex: '仓库所在机器的 Codex CLI 可执行文件路径',
            claude: '仓库所在机器的 Claude Code CLI 可执行文件路径',
            dataDir: '仓库所在机器的审查数据目录，留空使用默认位置',
          }[k],
        },
      ]),
    ),
  },
  viewsContainers: { activitybar: [{ id: 'reviewhub', title: 'ReviewHub', icon: 'media/review.svg' }] },
  views: {
    reviewhub: [
      { id: 'reviewhub.session', name: '代码审查', canToggleVisibility: false },
      {
        id: 'reviewhub.repository',
        name: '仓库文件',
        when: 'reviewhub.hasReview',
        collapsed: true,
        canToggleVisibility: false,
      },
    ],
  },
  viewsWelcome: [
    {
      view: 'reviewhub.session',
      contents:
        '审查工作树改动，或跨目录选择文件和文件夹组成模块。\n[设置项目 AI 与模型](command:reviewhub.configureAI)\n[关联项目审查规范](command:reviewhub.standard)\n[新建审查](command:reviewhub.new)\n[切换审查](command:reviewhub.switch)',
    },
  ],
  menus: {
    'view/title': [
      ...menu('new switch refresh', 'view == reviewhub.session', 'navigation'),
      ...menu('add all', 'view == reviewhub.session && reviewhub.canAdd', 'navigation'),
      ...menu('inspect', 'view == reviewhub.session && reviewhub.hasReview', 'navigation'),
      ...menu(
        'chat report findFile manual complete',
        'view == reviewhub.session && reviewhub.hasReview',
        'reviewActions',
      ),
      ...menu('configureAI standard deleteReview', 'view == reviewhub.session', 'reviewhub'),
      ...menu('findFile refresh', 'view == reviewhub.repository', 'navigation'),
    ],
    'view/item/context': [
      'file:diff reviewed',
      'reviewedFile:diff unreviewed',
      'rereviewFile:diff reviewed unreviewed',
      'frozenFile:diff',
      'comment:edit resolve reopen',
      'draft:edit resolve selected',
      'commentsGroup:all',
      'aiPending:accept edit delete',
      'aiDraft:edit delete selected resolve',
      'aiReadOnly:edit delete resolve',
      'task:fix copy cancel',
      'scopeGroup:add',
      'scope:remove',
      'repositoryCandidate:includeFile',
    ].flatMap((x) => {
      const [kind, keys] = x.split(':')
      const view = kind === 'repositoryCandidate' ? 'reviewhub.repository' : 'reviewhub.session'
      return menu(keys, 'view == ' + view + ' && viewItem == ' + kind, 'inline')
    }),
    'editor/context': menu('add diff reviewed unreviewed', 'editorTextFocus', 'reviewhubMore'),
    'editor/title': menu('ask', 'reviewhub.canComment && resourceScheme != reviewhub', 'navigation'),
    'explorer/context': menu(
      'module files add',
      'resourceScheme == file || resourceScheme == vscode-remote',
      'reviewhub',
    ),
    'scm/title': menu('working', 'scmProvider == git', 'reviewhub'),
    'comments/commentThread/context': [
      ...menu('reply replyFix', 'commentController == reviewhub && commentThread == followable', 'inline'),
      ...menu('save askRange send', 'commentController == reviewhub && !commentThread', 'inline'),
      ...menu(
        'reply',
        'commentController == reviewhub && (commentThread == saved || commentThread == resolved || commentThread == aiPending)',
        'inline',
      ),
    ],
    'comments/comment/context': [
      ...menu(
        'applyEdit fixEdit cancelEdit',
        'commentController == reviewhub && comment == reviewhubEditing',
        'inline',
      ),
      ...menu(
        'applyEdit cancelEdit',
        'commentController == reviewhub && comment == reviewhubEditOnly',
        'inline',
      ),
      ...menu(
        'commitReply commitReplyFix cancelEdit',
        'commentController == reviewhub && comment == reviewhubReplyFix',
        'inline',
      ),
      ...menu(
        'commitReply cancelEdit',
        'commentController == reviewhub && comment == reviewhubReply',
        'inline',
      ),
    ],
    'comments/commentThread/title': [
      ...menu(
        'edit resolve',
        'commentController == reviewhub && (commentThread == saved || commentThread == followable)',
        'navigation',
      ),
      ...menu('edit reopen', 'commentController == reviewhub && commentThread == resolved', 'navigation'),
      ...menu(
        'accept edit delete',
        'commentController == reviewhub && commentThread == aiPending',
        'navigation',
      ),
    ],
    commandPalette: menu(
      'selected save askRange send reply browse includeFile accept delete submitFix applyEdit fixEdit cancelEdit commitReply commitReplyFix replyFix',
      'false',
      'reviewhub',
    ),
  },
}
require('fs').writeFileSync('package.json', JSON.stringify(p, null, 2) + '\n')
