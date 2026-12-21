const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const fixture = require('./fixture.cjs')
const read = (p) => fs.readFileSync(p, 'utf8')
if (process.env.GITHUB_ACTIONS && process.platform === 'linux' && fs.existsSync('/usr/bin/google-chrome')) {
  test('ReviewHub Diff supports hunk and file navigation, selection on both sides, comments and safe source rendering', (t) => {
    const f = fixture()
    t.after(f.cleanup)
    const html = path.join(f.dir, 'test.html')
    const body = read('src/diffView.ts').split('<body>')[1].split('<script')[0]
    fs.writeFileSync(
      html,
      `<!doctype html><html><meta charset="utf-8"><style>${read('media/reviewDiff.css')}</style><body>${body}
  <script>const sent=[];function acquireVsCodeApi(){return {postMessage:m=>sent.push(m)}}</script>
  <script>${read('media/reviewDiff.js')}</script><script>
  const send=data=>window.dispatchEvent(new MessageEvent('message',{data}))
  const check=value=>{if(!value)throw Error('check failed')}
  send({type:'diff',id:'r',writable:true,fix:false,comments:[],file:'timer.cpp',originalPath:'timer.cpp',before:'old\\nmid\\nend',after:'new\\nmid\\n<img src=x>',hunks:[{index:0,oldIndex:0,count:1,oldCount:1},{index:2,oldIndex:2,count:1,oldCount:1}]})
  check(!document.querySelector('img') && document.querySelectorAll('.hunk').length===2)
  el('next').click()
  check(el('number').textContent==='2 / 2')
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
      { encoding: 'utf8', timeout: 25000, stdio: 'pipe' },
    )
    assert.match(output.slice(0, 125), /data-test="pass"/)
  })
}
