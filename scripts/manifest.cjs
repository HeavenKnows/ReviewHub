const p = require('../package.json')
const titles = {
  new: 'New Review',
  working: 'Review Working Tree',
  module: 'Review Module',
  files: 'Review Selected Files',
  add: 'Add to Current Review',
  remove: 'Remove Scope',
  switch: 'Switch Review',
  source: 'Open Full Source',
  browse: 'Open Repository File',
  findFile: 'Find Repository File',
  includeFile: 'Add File to Review',
  diff: 'Open Diff',
  reviewed: 'Mark Reviewed',
  comments: 'Show Review Comments',
  comment: 'Add Comment',
  ask: 'Ask AI',
  save: 'Save Comment',
  send: 'Save & Send',
  reply: 'Reply',
  edit: 'Edit Comment',
  reanchor: 'Re-anchor to Selection',
  selected: 'Send Selected',
  all: 'Send All Pending',
  export: 'Export Tasks',
  copy: 'Copy Agent Prompt',
  status: 'Show Task Status',
  cancel: 'Cancel Task',
  run: 'Run Queued Codex Task',
  fix: 'Review Fix',
  resolve: 'Resolve',
  reopen: 'Reopen',
  refresh: 'Refresh Snapshot',
  complete: 'Complete Review',
}
const command = (k) => 'reviewhub.' + k
const icons = {
  new: 'add',
  findFile: 'search',
  includeFile: 'add',
  ask: 'sparkle',
  refresh: 'refresh',
  all: 'send',
  reviewed: 'check',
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
  configuration: {
    title: 'ReviewHub',
    properties: Object.fromEntries(
      Object.entries({ node: 'node', codex: 'codex', dataDir: '' }).map(([k, v]) => [
        'reviewhub.' + k,
        { type: 'string', scope: 'machine', default: v, description: 'Workspace host ' + k + ' path' },
      ]),
    ),
  },
  viewsContainers: { activitybar: [{ id: 'reviewhub', title: 'ReviewHub', icon: 'media/review.svg' }] },
  views: {
    reviewhub: [
      { id: 'reviewhub.session', name: 'Review', canToggleVisibility: false },
      {
        id: 'reviewhub.repository',
        name: 'Repository Files',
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
        'Start with local changes or review an unchanged module.\n[New Review](command:reviewhub.new)\n[Switch Review](command:reviewhub.switch)',
    },
  ],
  menus: {
    'view/title': [
      ...menu('new switch refresh all', 'view == reviewhub.session', 'navigation'),
      ...menu('findFile', 'view == reviewhub.session && reviewhub.hasReview', 'navigation'),
      ...menu('findFile refresh', 'view == reviewhub.repository', 'navigation'),
    ],
    'view/item/context': [
      'file:diff reviewed',
      'comment:resolve reopen selected',
      'task:fix copy cancel',
      'scope:remove',
      'repositoryCandidate:includeFile',
    ].flatMap((x) => {
      const [kind, keys] = x.split(':')
      const view = kind === 'repositoryCandidate' ? 'reviewhub.repository' : 'reviewhub.session'
      return menu(keys, 'view == ' + view + ' && viewItem == ' + kind, 'inline')
    }),
    'editor/context': [
      ...menu('ask', 'reviewhub.canComment && resourceScheme != reviewhub', 'reviewhub'),
      ...menu('comment', 'reviewhub.canComment', 'reviewhub'),
      ...menu('add diff reviewed', 'editorTextFocus', 'reviewhubMore'),
    ],
    'editor/title': menu('ask', 'reviewhub.canComment && resourceScheme != reviewhub', 'navigation'),
    'explorer/context': menu(
      'module files add',
      'resourceScheme == file || resourceScheme == vscode-remote',
      'reviewhub',
    ),
    'scm/title': menu('working', 'scmProvider == git', 'reviewhub'),
    'comments/commentThread/context': [
      ...menu('save send', 'commentController == reviewhub && !commentThread', 'inline'),
      ...menu('reply', 'commentController == reviewhub && commentThread == saved', 'inline'),
    ],
    'comments/commentThread/title': menu(
      'resolve reopen',
      'commentController == reviewhub && commentThread == saved',
      'navigation',
    ),
    commandPalette: menu('save send reply browse includeFile', 'false', 'reviewhub'),
  },
}
require('fs').writeFileSync('package.json', JSON.stringify(p, null, 2) + '\n')
