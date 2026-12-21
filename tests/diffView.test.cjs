const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const fixture = require('./fixture.cjs')
const read = (p) => fs.readFileSync(p, 'utf8')
if (process.env.GITHUB_ACTIONS && process.platform === 'linux') {
  test('ReviewHub Diff opens from ready, displays real commit changes, navigates and accepts comments on both sides', (t) => {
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
      `<!doctype html><html><meta charset="utf-8"><style>${read('media/reviewDiff.css')}</style><body>${body}
  <script>
  const sent=[], errors=[]
  window.addEventListener('error',e=>{ errors.push(e.message);document.documentElement.dataset.error=e.message })
  const send=data=>window.dispatchEvent(new MessageEvent('message',{data}))
  function acquireVsCodeApi(){return {postMessage(m){
    sent.push(m)
    if(m.type==='ready')queueMicrotask(()=>send(${JSON.stringify(initial)}))
  }}}
  </script>
  <script>${read('media/reviewDiff.js')}</script><script>
  const check=value=>{if(!value)throw Error('check failed')}
  check(!errors.length && sent.length===1 && sent[0].type==='ready')
  check(el('loading').hidden && el('file').textContent==='src/event_api.hpp')
  check(document.querySelectorAll('.after.changed').length===3)
  check(document.querySelector('.after.changed code').innerText==='int first();')
  check(document.querySelector('.after.changed').getBoundingClientRect().height>0)
  check(el('prev').innerText==='↑ 上一处' && el('next').innerText==='下一处 ↓')
  check(el('prevFile').innerText.includes('上一文件') && el('nextFile').innerText.includes('下一文件'))
  send({type:'diff',id:'r',writable:true,fix:false,comments:[],file:'timer.cpp',originalPath:'timer.cpp',before:'old\\nmid\\nend',after:'new\\nmid\\n<img src=x>',hunks:[{index:0,oldIndex:0,count:1,oldCount:1},{index:2,oldIndex:2,count:1,oldCount:1}]})
  check(!document.querySelector('img') && document.querySelectorAll('.hunk').length===2)
  el('next').click()
  check(el('number').textContent==='2 / 2')
  el('prev').click()
  check(el('number').textContent==='1 / 2')
  const cells=document.querySelectorAll('.after.cell')
  cells[0].querySelector('.plus').dispatchEvent(new PointerEvent('pointerdown',{button:0}))
  cells[1].dispatchEvent(new PointerEvent('pointerenter'))
  window.dispatchEvent(new PointerEvent('pointerup'))
  const field=document.querySelector('textarea')
  field.value='comment'
  field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))
  check(sent.at(-1).type==='comment' && sent.at(-1).first===0 && sent.at(-1).last===1 && sent.at(-1).side==='after')
  send({type:'done',id:'r',action:'comment'})
  document.querySelector('.before .plus').click()
  document.querySelector('.tabs button:last-child').click()
  document.querySelector('textarea').value='why?'
  document.querySelector('.primary').click()
  check(sent.at(-1).type==='ask' && sent.at(-1).side==='before')
  send({type:'done',id:'r',action:'ask'})
  el('nextFile').click()
  check(sent.at(-1).type==='file' && sent.at(-1).direction===1)
  el('layout').click()
  check(document.querySelectorAll('.row').length===5)
  el('locate').click()
  check(sent.at(-1).type==='locate')
  const big={type:'diff',id:'big',file:'big.cpp',originalPath:'big.cpp',before:'old\\n'.repeat(600),after:'new\\n'.repeat(600),hunks:[{index:0,oldIndex:0,count:600,oldCount:600}],line:301}
  send({...big,comments:[{side:'after',first:300,last:300,body:'in the middle',replies:[]}]})
  check(document.querySelector('.discussion .body')?.textContent==='in the middle')
  el('open').click()
  check(sent.at(-1).side==='after' && sent.at(-1).first===300)
  send({...big,comments:[],historical:true})
  check(document.querySelector('.before.selected')?.dataset.line==='300')
  check(!errors.length)
  document.documentElement.dataset.test='pass'
  </script></body></html>`,
    )
    const output = require('node:child_process').execFileSync(
      '/usr/bin/google-chrome',
      [
        '--headless',
        '--no-sandbox',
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
  })
}
