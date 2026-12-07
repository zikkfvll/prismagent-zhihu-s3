import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const bundle = await build({
  root:fileURLToPath(new URL('../../',import.meta.url)),configFile:false,logLevel:'silent',
  define:{'process.env.NODE_ENV':'"production"'},
  build:{write:false,target:'esnext',rolldownOptions:{input:fileURLToPath(new URL('./online-workspace.fixture.jsx',import.meta.url))}},
})
const code = bundle.output.find(item=>item.type==='chunk' && item.isEntry).code

test('线上 App 从完整快照离开岔路、打开认知档案、解除理由关联并校正冲突文本', {timeout:30_000}, async t => {
  const mac='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE || (existsSync(mac) ? mac : undefined)})
  t.after(()=>browser.close())
  const origin='http://127.0.0.1:17349'
  async function open(hash) {
    const page=await browser.newPage()
    page.setDefaultTimeout(5000)
    const errors=[]
    page.on('pageerror',error=>errors.push(error.message))
    await page.route(origin+'/**',route=>new URL(route.request().url()).pathname==='/bundle.js'
      ? route.fulfill({contentType:'text/javascript',body:code})
      : route.fulfill({contentType:'text/html',body:'<body><script type="module" src="/bundle.js"></script>'}))
    await page.goto(origin+hash)
    return {page,errors}
  }

  const lab=await open('/#/m/m/lab')
  await lab.page.getByRole('button',{name:'查看依据'}).click()
  const reasonEditor=lab.page.locator('.v2-lab-reason-edit').first()
  await reasonEditor.locator('summary').click()
  const firstCondition=reasonEditor.locator('select').first()
  assert.equal(await firstCondition.inputValue(),'access:0')
  await firstCondition.selectOption('')
  await lab.page.waitForFunction(()=>window.writes.length===1)
  assert.deepEqual(await lab.page.evaluate(()=>window.writes.map(w=>[w.command,w.expectedRevision])),
    [[{type:'reason',op:'link',id:'r1'},1]])
  await lab.page.keyboard.press('Escape')
  await lab.page.getByRole('button',{name:'PrismAgent 首屏',exact:true}).first().click()
  await lab.page.waitForURL(origin+'/#/')
  assert.deepEqual(lab.errors,[])

  const assets=await open('/#/profile/assets')
  await assets.page.getByRole('heading',{name:'个人中心',exact:true}).waitFor()
  assert.deepEqual(await assets.page.getByRole('navigation',{name:'个人中心导航'}).getByRole('button').allTextContents(),
    ['认知档案', '个性化设置'])
  assert.deepEqual(await assets.page.evaluate(()=>window.cursors),[])
  assert.deepEqual(assets.errors,[])

  const {page:data}=await open('/#/profile/data')
  await data.getByRole('heading',{name:'导出在线数据'}).waitFor()
  assert.equal(await data.getByRole('button',{name:'导入数据'}).count(),0)
  const download=data.waitForEvent('download')
  await data.getByRole('button',{name:'导出数据'}).click()
  const downloaded=await download
  assert.match(downloaded.suggestedFilename(),/^prismagent-export-/)
  const exported=JSON.parse(await readFile(await downloaded.path(),'utf8'))
  assert.equal(exported.format,'PrismAgent.export')
  assert.equal(exported.versions[0].topic,'线上已保存判断')
  await data.getByRole('button',{name:'删除我的全部在线数据'}).click()
  const confirmation=data.getByRole('dialog')
  await confirmation.getByText(/个人 API 密钥/).waitFor()
  await confirmation.getByRole('button',{name:'取消'}).click()
  assert.equal(await data.evaluate(()=>window.writes.length),0)
  await data.getByRole('button',{name:'删除我的全部在线数据'}).click()
  await Promise.all([data.waitForEvent('load'),confirmation.getByRole('button',{name:'确认永久删除'}).click()])
  await data.getByRole('heading',{name:'导出在线数据'}).waitFor()
  assert.equal(await data.evaluate(()=>sessionStorage.getItem('test.workspace.cleared')),'yes')
  assert.equal(await data.locator('.v2-profile-storage-meter strong').allTextContents().then(x=>x.join(',')),'0,0,0')

  const chat=await open('/#/m/m/chat')
  await chat.page.getByText('甲乙',{exact:true}).first().waitFor()
  await chat.page.evaluate(()=>window.emitConflict())
  await chat.page.getByText('校正后的正文',{exact:true}).first().waitFor()
  assert.deepEqual(await chat.page.evaluate(()=>window.cursors),Array(2).fill(['/api/matters/m/events',null]))
  assert.deepEqual(chat.errors,[])
})
