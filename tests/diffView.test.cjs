const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const fixture = require('./fixture.cjs')
const read = (p) => fs.readFileSync(p, 'utf8')
const browser =
  process.env.REVIEWHUB_TEST_BROWSER ||
  (process.env.GITHUB_ACTIONS && process.platform === 'linux' && '/usr/bin/google-chrome')
if (browser) {
  test('ReviewHub Diff opens from ready, displays real commit changes, highlights syntax and limits actions to target lines', (t) => {
    const f = fixture()
    t.after(f.cleanup)
    const html = path.join(f.dir, 'test.html')
    const body = read('src/diffView.ts').split('<body>')[1].split('<script')[0]
    const file = 'src/event_api.hpp'
    f.write(file, '#pragma once\n')
    f.git('add', file)
    f.git('commit', '-qm', 'before')
    const base = f.git('rev-parse', 'HEAD')
    f.write(file, '#pragma once\nint first();\nint second();\nint third();\n')
    f.git('commit', '-qam', 'add three lines')
    const target = f.git('rev-parse', 'HEAD')
    const review = f.create([{ kind: 'commit', base, target }])
    const comparison = f.rpc('compare', review.id, { path: file })
    const initial = { type: 'diff', id: 'initial', comments: [], file, writable: true, ...comparison }
    fs.writeFileSync(
      html,
      `<!doctype html><html><meta charset="utf-8"><style>code{background:#444;padding:3px;color:white;border-radius:3px}${read('media/reviewDiff.css')}</style><body>${body}
  <script>
  const sent=[], errors=[]
  window.addEventListener('error',e=>{ errors.push(e.message);document.documentElement.dataset.error=e.message })
  const send=data=>window.dispatchEvent(new MessageEvent('message',{data}))
  function acquireVsCodeApi(){return {postMessage(m){
    sent.push(m)
    if(m.type==='ready')queueMicrotask(()=>send(${JSON.stringify(initial)}))
  }}}
  </script>
  <script src="${require('node:url').pathToFileURL(path.resolve('dist/diffSyntax.js')).href}"></script>
  <script>${read('media/reviewDiff.js')}</script><script>
  let checkNumber=0; const check=value=>{checkNumber++;if(!value)throw Error('check failed '+checkNumber)}
  check(!errors.length && sent.length===1 && sent[0].type==='ready')
  check(el('loading').hidden && el('file').textContent==='src/event_api.hpp')
  check(document.querySelectorAll('.after.changed').length===3)
  check(getComputedStyle(document.querySelector('.after code')).backgroundColor==='rgba(0, 0, 0, 0)')
  check(document.querySelector('.tok-meta,.tok-keyword') && document.querySelector('.tok-title'))
  check(document.querySelector('.before .plus').hidden && !document.querySelector('.before button.line'))
  document.querySelector('.before .plus').click()
  check(!document.querySelector('.discussion'))
  check(document.querySelector('.after.changed code').innerText==='int first();')
  check(document.querySelector('.after.changed').getBoundingClientRect().height>0)
  check(el('prev').innerText==='↑ 上一处' && el('next').innerText==='下一处 ↓')
  check(el('prevFile').innerText.includes('上一文件') && el('nextFile').innerText.includes('下一文件'))
  check(el('open').innerText==='查看源码' && !el('locate'))
  el('open').click()
  check(sent.at(-1).type==='open' && sent.at(-1).editor===true)
  document.querySelector('.after.changed .line').click()
  check(sent.at(-1).type==='open' && !sent.at(-1).editor)
  send({type:'diff',id:'r',writable:true,fix:false,comments:[],file:'timer.cpp',originalPath:'timer.cpp',before:'old\\nmid\\nend',after:'new\\nmid\\n<img src=x>',hunks:[{index:0,oldIndex:0,count:1,oldCount:1},{index:2,oldIndex:2,count:1,oldCount:1}]})
  check(!document.querySelector('img') && document.querySelectorAll('.hunk').length===2)
  el('next').click()
  check(el('number').textContent==='2 / 2')
  el('prev').click()
  check(el('number').textContent==='1 / 2')
  const key=(key, options={})=>window.dispatchEvent(new KeyboardEvent('keydown',{key,...options}))
  check(document.querySelector('.after.caret')?.dataset.line==='0')
  key('ArrowDown')
  key('ArrowUp',{shiftKey:true})
  check(document.querySelectorAll('.after.selected').length===2)
  key('c',{altKey:true,ctrlKey:true})
  const keyboard=document.querySelector('textarea')
  check(document.activeElement===keyboard)
  keyboard.value='keyboard'
  keyboard.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))
  check(sent.at(-1).type==='comment' && sent.at(-1).first===0 && sent.at(-1).last===1)
  send({type:'done',id:'r',action:'comment'})
  const cells=document.querySelectorAll('.after.cell')
  cells[0].querySelector('.plus').dispatchEvent(new PointerEvent('pointerdown',{button:0}))
  cells[1].dispatchEvent(new PointerEvent('pointerenter'))
  window.dispatchEvent(new PointerEvent('pointerup'))
  const field=document.querySelector('textarea')
  field.value='comment'
  field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))
  check(sent.at(-1).type==='comment' && sent.at(-1).first===0 && sent.at(-1).last===1 && sent.at(-1).side==='after')
  send({type:'done',id:'r',action:'comment'})
  document.querySelector('.after .plus').click()
  document.querySelector('.tabs button:last-child').click()
  document.querySelector('textarea').value='why?'
  document.querySelector('.primary').click()
  check(sent.at(-1).type==='ask' && sent.at(-1).side==='after')
  send({type:'done',id:'r',action:'ask'})
  send({type:'state',id:'r',writable:true,fix:true,comments:[{id:'one',side:'after',revision:1,first:0,last:0,author:'我',status:'草稿',body:'review this',replies:[],continuable:true,hasRepair:true}]})
  check(document.querySelector('.after.changed.commented .bubble'))
  document.querySelector('.bubble').click()
  check(document.querySelector('.primary').textContent==='回复')
  const entryAction=text=>Array.from(document.querySelectorAll('.entry button')).find(b=>b.textContent===text)
  entryAction('修复详情').click()
  check(sent.at(-1).type==='chat' && sent.at(-1).commentId==='one')
  entryAction('编辑').click()
  check(document.querySelector('textarea').value==='review this')
  document.querySelector('textarea').value='better'
  document.querySelector('.primary').click()
  check(sent.at(-1).type==='edit' && sent.at(-1).revision===1)
  send({type:'done',id:'r',action:'edit'})
  el('nextFile').click()
  check(sent.at(-1).type==='file' && sent.at(-1).direction===1)
  el('layout').click()
  check(document.querySelectorAll('.row').length===5)
  const big={type:'diff',id:'big',file:'big.cpp',originalPath:'big.cpp',before:'old\\n'.repeat(600),after:'new\\n'.repeat(600),hunks:[{index:0,oldIndex:0,count:600,oldCount:600}],line:301}
  send({...big,id:'folded',line:150,writable:true,comments:[]})
  key('ArrowDown',{shiftKey:true})
  check(document.querySelector('.after.caret')?.dataset.line==='150')
  check(document.querySelectorAll('.after.selected').length===2)
  key('Escape')
  send({...big,comments:[{side:'after',first:300,last:300,body:'in the middle',replies:[]}]})
  check(document.querySelector('.discussion .body')?.textContent==='in the middle')
  el('open').click()
  check(sent.at(-1).side==='after' && sent.at(-1).first===300)
  send({...big,id:'folded',line:150,writable:true,comments:[]})
  key('ArrowDown',{shiftKey:true})
  check(document.querySelector('.after.caret')?.dataset.line==='150')
  check(document.querySelectorAll('.after.selected').length===2)
  key('Escape')
  send({...big,comments:[],historical:true})
  check(document.querySelector('.before.selected')?.dataset.line==='300')
  send({type:'diff',id:'src',source:true,line:1,file:'demo.lua',originalPath:'demo.lua',before:'',after:'local x = 1 -- test',hunks:[],writable:true,comments:[],frozen:true,fix:true})
  check(!el('back').hidden && el('next').hidden && document.querySelectorAll('.cell').length===1)
  check(document.querySelector('.tok-comment')?.textContent==='-- test')
  document.querySelector('.plus').click()
  const input=document.querySelector('textarea')
  input.value='fix'
  input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true}))
  check(sent.at(-1).type==='comment' && sent.at(-1).fix)
  el('back').click()
  check(sent.at(-1).type==='back')
  send({...big,id:'updated',line:20,writable:true,comments:[]})
  send({type:'state',id:'updated',outsideBranch:true,stale:true,writable:false,comments:[]})
  check(rows.hidden && el('mark').hidden)
  send({type:'state',id:'updated',outsideBranch:false,stale:true,refreshable:true,comments:[]})
  check(sent.at(-1).type==='refresh' && sent.at(-1).automatic && sent.at(-1).line===20)
  const lines = [...Array(50).fill('// unrelated'), 'void Game::tick(int id) const', '{', ...Array(65).fill('  read(id);'), '}', ...Array(50).fill('// unrelated')]
  const original=lines.join('\\n')
  lines.splice(84,1)
  const method={type:'diff',id:'fn',file:'game.cpp',originalPath:'game.cpp',before:original,after:lines.join('\\n'),hunks:[{index:84,oldIndex:84,count:0,oldCount:1}],comments:[],writable:true,fix:true,canBack:true,canForward:true}
  send(method)
  check(rows.querySelectorAll('.fold').length===2)
  check(rows.querySelector('.before[data-line="117"]'))
  for (let i=50;i<=116;i++) check(rows.querySelector('.after[data-line="'+i+'"]'))
  el('layout').click()
  check(rows.querySelectorAll('.fold').length===2)
  check(rows.querySelector('.before[data-line="84"]') && rows.querySelector('.after[data-line="116"]'))
  const mouse=button=>window.dispatchEvent(new MouseEvent('mousedown',{button,cancelable:true}))
  mouse(3)
  check(sent.at(-1).type==='back')
  mouse(4)
  check(sent.at(-1).type==='forward')
  key('ArrowLeft',{altKey:true})
  check(sent.at(-1).type==='back')
  key('BrowserForward')
  check(sent.at(-1).type==='forward')
  check(el('mark').nextElementSibling===el('prevFile') && el('prevFile').nextElementSibling===el('nextFile'))
  const marker=rows.querySelector('.after[data-line="84"] .plus')
  marker.click()
  const draft=document.querySelector('textarea')
  draft.value='retain me'
  draft.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true}))
  const requestId=sent.at(-1).requestId
  check(requestId && !document.querySelector('.discussion'))
  rows.querySelector('.after[data-line="89"] .plus').click()
  check(document.querySelector('textarea') && !document.querySelector('textarea').disabled)
  key('Escape')
  send({type:'error',id:'fn',requestId,message:'save failed'})
  check(!draft.disabled && draft.value==='retain me')
  const stable=rows.querySelector('.after[data-line="50"] .plus')
  const observer=new MutationObserver(()=>{})
  observer.observe(stable,{childList:true,attributes:true})
  send({type:'state',id:'fn',writable:true,comments:[{id:'new',side:'after',first:84,last:84}]})
  check(marker.classList.contains('bubble') && observer.takeRecords().length===0)
  send({type:'state',id:'fn',writable:true,comments:[]})
  check(!marker.classList.contains('bubble'))
  key('Escape')
  key('ArrowDown')
  const savedLine=cursor.first
  send({...method,id:'another',canBack:true})
  mouse(3)
  send({...method,restore:true,canBack:false})
  check(cursor.first===savedLine && el('back').hidden && !el('forward').hidden)
  check(!window.dispatchEvent(new MouseEvent('mouseup',{button:3,cancelable:true})))
  send({...method,id:'added',before:'',after:'int value;\\n'.repeat(200),hunks:[{oldIndex:0,oldCount:0,index:0,count:200}]})
  check(!rows.querySelector('.before') && rows.querySelectorAll('.after').length===200 && el('layout').hidden)
  const firstAdded = rows.querySelector('.after')
  for (let width = 420; width <= 1020; width += 20) {
    document.body.style.width = width+'px'
    check(firstAdded.isConnected && firstAdded.clientWidth > width-40)
  }
  document.body.style.width=''
  const plain={...method,id:'module',moduleView:'plain',before:'',after:lines.join('\\n'),hunks:[]}
  send({...plain,after:'const item=1;\\n'.repeat(3000)})
  check(!rows.querySelector('.fold') && rows.querySelector('.sourceChunk'))
  move(2300,false,false)
  check(rows.querySelector('.after.caret')?.dataset.line==='2300')
  send(plain)
  check(!el('mark').hidden && !el('nextFile').hidden && !rows.querySelector('.changed,.fold,.before'))
  key('ArrowDown',{shiftKey:true})
  check(!el('authors'))
  const hit=n=>rows.querySelector('.after[data-line="'+n+'"]')
  const menu=n=>{
    hit(n).querySelector('code').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,button:2}))
    return JSON.parse(hit(n).dataset.vscodeContext)
  }
  const firstMenu=menu(0)
  check(firstMenu.webviewSection==='reviewhubTarget' && firstMenu.reviewhubPage==='module')
  check(JSON.parse(firstMenu.reviewhubRanges)[0].last===2)
  const query=firstMenu.reviewhubQuery
  send({type:'authors',id:'module',loading:true,query})
  send({type:'authors',id:'module',query,groups:[{first:1,last:2,label:'Fixture · 2026-02-02',detail:'commit title'}]})
  check(rows.querySelectorAll('.lineAuthor').length===2 && menu(1).reviewhubHasAuthors)
  const tag=hit(0).querySelector('.lineAuthor')
  check(tag.title==='commit title' && getComputedStyle(tag,'::after').content.includes('Fixture'))
  check(!hit(0).querySelector('code').textContent.includes('Fixture'))
  key('Escape')
  check(!rows.querySelector('.lineAuthor'))
  for(const n of [0,3])hit(n).querySelector('.line').dispatchEvent(new MouseEvent('click',{ctrlKey:true}))
  const ranges=JSON.parse(menu(3).reviewhubRanges)
  check(ranges.length===2 && ranges[0].first===1 && ranges[1].first===4)
  check(JSON.parse(menu(6).reviewhubRanges)[0].first===7)
  key('Escape')
  const dragged=document.createRange()
  dragged.setStart(hit(4).querySelector('code'),0)
  dragged.setEndAfter(hit(6).querySelector('code').lastChild)
  window.getSelection().removeAllRanges()
  window.getSelection().addRange(dragged)
  const span=JSON.parse(menu(5).reviewhubRanges)[0]
  check(span.first===5 && span.last===7)
  window.getSelection().removeAllRanges()
  send({type:'authors',id:'module',loading:true,query:92})
  send({type:'authors',id:'module',clear:true})
  send({type:'authors',id:'module',query:92,groups:[{first:1,last:1,label:'late'}]})
  check(!rows.querySelector('.lineAuthor'))
  send({type:'state',id:'module',comments:[],stale:true,refreshable:true,writable:false})
  check(sent.at(-1).type==='refresh' && sent.at(-1).automatic)
  send({...method,moduleView:'working'})
  check(el('original').innerText==='当前源码' && !el('mark').hidden && rows.querySelector('.changed'))
  el('original').click()
  check(sent.at(-1).type==='toggleModule')
  send({...method,id:'accept',task:true,inspection:{position:1,total:2,label:'待验收',location:'src/a.cpp',comment:'<i>text</i>',report:'fixed'}})
  const inspect=el('inspection')
  check(!inspect.hidden && !inspect.querySelector('i') && inspect.innerText.includes('fixed'))
  inspect.querySelector('.primary').click()
  check(sent.at(-1).type==='inspect' && sent.at(-1).command==='resolveNext' && inspect.querySelector('.primary').disabled)
  send({type:'done',id:'accept',action:'inspect'})
  check(!inspect.querySelector('.primary').disabled)
  send({type:'state',id:'accept',comments:[],inspection:undefined})
  check(inspect.hidden)
  // Return after AI updated a file while another page was active.
  const stale={stale:true,refreshable:true,writable:false,comments:[]}
  send({...plain,...stale,restore:true})
  check(sent.at(-1).type==='refresh' && sent.at(-1).id==='module')
  const refreshedCount=sent.length
  send({type:'state',id:'module',...stale,resume:true})
  check(sent.length===refreshedCount)
  send(plain)
  const plus=rows.querySelector('.after.caret .plus')
  check(plus && !plus.hidden && getComputedStyle(plus).opacity==='1')
  plus.dispatchEvent(new PointerEvent('pointerdown',{button:0}))
  send({type:'state',id:'module',...stale})
  check(sent.length===refreshedCount)
  window.dispatchEvent(new Event('blur'))
  window.dispatchEvent(new PointerEvent('pointerup'))
  check(sent.length===refreshedCount+1 && sent.at(-1).type==='refresh')
  send(plain)
  rows.querySelector('.after .plus').click()
  const pendingDraft=rows.querySelector('textarea')
  pendingDraft.value='unfinished'
  pendingDraft.dispatchEvent(new Event('input'))
  send({type:'state',id:'module',...stale})
  check(pendingDraft.isConnected && sent.length===refreshedCount+1)
  key('Escape')
  window.dispatchEvent(new Event('focus'))
  check(sent.length===refreshedCount+2 && sent.at(-1).type==='refresh')
  send(plain)
  rows.querySelector('.after .plus').click()
  check(rows.querySelector('textarea').value==='unfinished')
  key('Escape')
  check(el('viewKind').textContent==='最新审查')
  send({...method,task:true,repair:true,canReturn:true,writable:false})
  check(el('viewKind').textContent==='修复验收')
  check(el('columns').textContent.includes('修复前') && el('columns').textContent.includes('修复后'))
  check(!el('returnReview').hidden && el('returnReview').textContent==='查看最新审查')
  el('returnReview').click()
  check(sent.at(-1).type==='returnReview')
  const previousCount=sent.length
  send({type:'state',id:method.id,comments:[],followRepair:true,inspection:{position:1,total:1,label:'待验收',comment:'hold'}})
  check(sent.length===previousCount)
  send({type:'state',id:method.id,comments:[],followRepair:true,inspection:undefined})
  check(sent.length===previousCount+1 && sent.at(-1).automatic && sent.at(-1).type==='refresh')
  send({type:'state',resume:true,id:'missed-page'})
  check(sent.at(-1).type==='ready')
  check(!errors.length)
  document.documentElement.dataset.test='pass'
  </script></body></html>`,
    )
    runBrowser(f, html)
  })
  test('Repair chat can steer, request stop and continue typing during a run', (t) => {
    const f = fixture()
    t.after(f.cleanup)
    const html = path.join(f.dir, 'chat.html')
    const url = (f) => require('node:url').pathToFileURL(path.resolve(f)).href
    const body = read('src/chat.ts').split('<body>')[1].split('<script')[0]
    fs.writeFileSync(
      html,
      `<!doctype html><html><meta charset="utf-8"><style>${read('media/fixes.css')}</style><body>${body}
<script>window.addEventListener('error',e=>{document.documentElement.dataset.error=e.message})
const sent=[]
function acquireVsCodeApi(){return {postMessage(m){sent.push(m)}}}
const emit=data=>window.dispatchEvent(new MessageEvent('message',{data}))
</script><script src="${url('dist/markdown.js')}"></script><script src="${url('media/preview.js')}"></script><script>${read('media/fixes.js')}</script><script>
const t={id:'live',files:[],issues:[{id:'c',path:'a.cpp',body:'fix this please',location:'L1'}],eligible:[],state:'running',warnings:[],tests:[],progress:[],cancellable:true,acceptsInput:true}
const insist=(b,m)=>{if(!b)throw Error(m)}
const initialReview={...t,id:'scan',issues:[],inspection:{label:'Skill · test',count:3},label:'执行中'}
emit({type:'turns',turns:[initialReview],writable:true})
insist(main.innerText.includes('AI 初审') && !bar.hidden,'scan status')
insist(!main.querySelector('.issues') && form.querySelector('.composer').hidden,'no review comments')
main.querySelector('.stop').click()
insist(sent.at(-1).type==='stop' && sent.at(-1).id==='scan','stop scan')
emit({type:'turns',turns:[{...initialReview,end:'now',state:'succeeded',label:'初审完成',files:[{path:'a.cpp',status:'已修改'}],inspection:{...initialReview.inspection,captured:true,summary:'已修正'}}],writable:true})
insist(main.innerText.includes('1 个文件变化') && main.innerText.includes('已修正'),'show repair impact')
main.querySelector('.file').click()
insist(sent.at(-1).type==='diff' && sent.at(-1).path==='a.cpp','open changed file')
emit({type:'turns',turns:[t],writable:true})
input.value='followup';input.oninput()
insist(send.textContent==='排队补充'&&!send.disabled,'queue button')
emit({type:'activity',id:t.id,state:{steerable:true}})
insist(send.textContent==='补充修复'&&!send.disabled,'steer button')
const hit=opts=>input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',cancelable:true,...opts}))
const beforeAsk=sent.length
hit({shiftKey:true});hit({isComposing:true})
insist(sent.length===beforeAsk,'newline / IME')
hit({ctrlKey:true})
insist(sent.length===beforeAsk+1 && sent.at(-1).type==='askSeparate' && sent.at(-1).scope==='live','separate question')
emit({type:'asked'})
input.value='followup';input.oninput()
hit({})
insist(sent.at(-1).steer&&sent.at(-1).scope==='live','steer message')
emit({type:'submitted'})
insist(!input.value&&!input.disabled,'input')
document.querySelector('#stop').click()
insist(sent.at(-1).type==='stop'&&sent.at(-1).id==='live','stop')
emit({type:'turns',turns:[{...t,state:'cancelled',end:'now',acceptsInput:false,cancellable:false}],writable:true})
insist(document.querySelector('#activity').hidden,'finished')
const ended={...t,acceptsInput:false,cancellable:false,end:'now',state:'succeeded'}
const comment=(id,path,report)=>({...t.issues[0],id,path,body:'issue '+id,report,label:'已修改',outcome:'fixed'})
const a=comment('a','a.cpp','[查看文件](a.cpp#L4)'),b=comment('b','b.cpp','second report')
const original={...ended,id:'batch-id',eligible:['a','b'],issues:[a,b]}
const other={...ended,id:'other',eligible:['d'],issues:[comment('d','a.cpp','unrelated')]}
emit({type:'turns',turns:[original,other],writable:true,focusComment:'b'})
const card=id=>main.querySelector('.turn[data-id="'+id+'"]')
insist(main.children.length===3&&card('a')&&card('b')&&card('d'),'one frame per comment')
insist(!card('a').textContent.includes('second report') && card('b').textContent.includes('second report'),'batch report isolation')
insist(!main.textContent.includes('本轮')&&!main.textContent.includes('第 1 轮')&&!main.textContent.includes('任务'),'no task UI')
card('a').querySelector('.source-ref').click()
insist(sent.at(-1).type==='open' && sent.at(-1).id==='batch-id' && sent.at(-1).line===4,'source link')
input.value='why';input.oninput()
insist(target.textContent.includes('b.cpp') && batch.textContent.includes('3'),'comment target')
hit({ctrlKey:true})
insist(sent.at(-1).type==='askSeparate' && sent.at(-1).commentId==='b','question scoped to comment')
emit({type:'asked'})
input.value='change';input.oninput()
hit({})
insist(sent.at(-1).scope==='batch-id' && sent.at(-1).commentId==='b' && sent.at(-1).ids.join()==='b','reply to only one comment from batch')
emit({type:'submitted',scope:'b'})
card('b').open=false
const follow={...t,id:'follow',adjustment:'adjust this',issues:[b]}
const old={...original,eligible:['a']}
emit({type:'turns',turns:[old,other,follow],writable:true})
insist(main.children.length===3&&card('b').open,'append to previous frame')
insist(card('b').querySelectorAll('.issues').length===1 && card('b').querySelectorAll('.run').length===2,'single original')
insist(card('b').textContent.includes('adjust this') && target.textContent.includes('b.cpp'),'grouped target')
emit({type:'activity',id:'follow',state:{steerable:true},turn:{steps:[{type:'note',items:['before']},{type:'supplement',items:['new requirement'],commentId:'b'},{type:'note',items:['after']}]}})
const stream=card('b').querySelector('.run[data-id="follow"] .timeline')
insist(stream.childElementCount===3 && stream.children[1].textContent.includes('new requirement'),'stream in correct frame')
const finished={...ended,id:'follow',eligible:['b'],adjustment:follow.adjustment,issues:[b]}
emit({type:'turns',turns:[old,other,finished],writable:true})
input.value='next';input.oninput()
hit({})
insist(sent.at(-1).scope==='follow' && sent.at(-1).type==='adjust','next command uses newest execution')
emit({type:'submitted',scope:'b'})
input.value='draft';input.oninput()
emit({type:'turns',turns:[old,other,{...finished,eligible:[]}],writable:true})
insist(send.disabled && input.value==='draft','never redirect an existing draft')
input.value='';input.oninput()
card('a').querySelector('.reply-comment').click()
input.value='all';input.oninput()
batch.click()
hit({})
insist(sent.at(-1).scope==='all' && sent.at(-1).ids.join()==='a,d','explicit batch only')
emit({type:'submitted'})
emit({type:'turns',turns:[{...finished,eligible:[]}],writable:false})
input.value='why';input.oninput()
insist(send.disabled && !askSeparate.disabled,'closed review read only')
askSeparate.click()
insist(sent.at(-1).type==='askSeparate' && sent.at(-1).commentId==='b','question on resolved issue')
document.documentElement.dataset.test='pass'
</script></body></html>`,
    )

    runBrowser(f, html)
  })
  function runBrowser(f, html) {
    const output = require('node:child_process').execFileSync(
      browser,
      [
        '--headless',
        ...(process.env.GITHUB_ACTIONS ? ['--no-sandbox'] : []),
        '--disable-background-networking',
        '--disable-gpu',
        '--no-first-run',
        '--user-data-dir=' + path.join(f.dir, 'profile'),
        '--dump-dom',
        require('node:url').pathToFileURL(html).href,
      ],
      { encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024, stdio: 'pipe' },
    )
    assert.match(output.slice(0, 400), /data-test="pass"/)
  }
}

test('Diff folding preserves changed functions on both sides without expanding unrelated methods', () => {
  const { functionLines } = require('node:vm').runInNewContext(read('dist/diffSyntax.js') + ';reviewSyntax')
  const hunks = [{ oldIndex: 3, oldCount: 1, index: 3, count: 1 }]
  for (const [path, lines] of [
    [
      'test.cpp',
      [
        'void first() {}',
        'int App::calc() const',
        '{',
        ' if (ready) { read("}"); } // }',
        ' return 1;',
        '}',
        'void last() {}',
      ],
    ],
    [
      'test.lua',
      [
        '-- hello',
        'local function calc()',
        '  if ready then',
        '    read("end")',
        '  end',
        'end',
        'function last() end',
      ],
    ],
    [
      'test.py',
      ['# hello', 'def calc():', '  if ready:', '    read()', '  log()', '  return 1', 'def last(): pass'],
    ],
  ]) {
    for (const old of [true, false]) {
      assert.deepEqual([...functionLines(path, lines, hunks, old)], [0, 1, 1, 1, 1, 1, 0], path)
    }
  }
})
