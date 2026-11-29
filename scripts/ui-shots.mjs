/**
 * README 截图：把本地预览页渲染成 PNG（2× DPR），再由调用方转成 docs/*.jpg。
 *
 *   node scripts/ui-shots.mjs <输出目录>
 *
 * 需要先跑过 `node scripts/ui-preview.mjs`（生成 %TEMP%\dsh-genshin-preview），
 * 以及 REACT_DIR 下已装好 React 18 UMD。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'

const outDir = process.argv[2] || join(process.env.TEMP || '.', 'dsh-shots')
mkdirSync(outDir, { recursive: true })

const previewDir = join(process.env.TEMP || '.', 'dsh-genshin-preview')
if (!existsSync(join(previewDir, 'tab-overview.html'))) {
  console.error('缺预览页面：先运行 node scripts/ui-preview.mjs')
  process.exit(1)
}

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  const target = join(previewDir, url.pathname.replace(/^\//, '') || 'index.html')
  if (!existsSync(target)) {
    res.writeHead(404)
    res.end('missing')
    return
  }
  res.writeHead(200, {
    'content-type': target.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream',
  })
  res.end(readFileSync(target))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = 'http://127.0.0.1:' + server.address().port

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const port = 10700 + Math.floor(Math.random() * 200)
const profileDir = join(process.env.TEMP || '.', 'dsh-shots-profile')
const child = spawn(
  EDGE,
  ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`, '--window-size=1240,1560', 'about:blank'],
  { detached: true, stdio: 'ignore' },
)
child.unref()

let targets = null
for (let i = 0; i < 40; i += 1) {
  await new Promise((resolve) => setTimeout(resolve, 400))
  try {
    targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
    if (targets.some((t) => t.type === 'page' && t.webSocketDebuggerUrl)) break
  } catch {
    /* browser still starting */
  }
}
const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
const ws = new WebSocket(page.webSocketDebuggerUrl)
let nextId = 0
const pending = new Map()
ws.addEventListener('message', (event) => {
  const message = JSON.parse(event.data)
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message)
    pending.delete(message.id)
  }
})
await new Promise((resolve) => ws.addEventListener('open', resolve))
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const id = (nextId += 1)
    pending.set(id, resolve)
    ws.send(JSON.stringify({ id, method, params }))
  })
const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  return result.result?.result?.value
}

await send('Runtime.enable')
await send('Page.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 1500, deviceScaleFactor: 2, mobile: false, screenHeight: 1500 })

/** 截一张：tab 页面，可选滚动到某段文字所在的卡片。 */
async function shot(name, tabPage, anchorText, clickText) {
  await send('Page.navigate', { url: `${origin}/${tabPage}` })
  await new Promise((resolve) => setTimeout(resolve, 7000))
  if (clickText) {
    const clicked = await evaluate(`(() => {\n      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim().startsWith(${JSON.stringify(clickText)}));\n      if (!btn) return 'missing';\n      btn.click();\n      return 'ok';\n    })()`)
    await new Promise((resolve) => setTimeout(resolve, 2500))
    console.log('  click ' + clickText + ': ' + clicked)
  }
  let clip = null
  if (anchorText) {
    clip = await evaluate(`(() => {
      const scroller = document.querySelector('.dga-scroll');
      const heads = [...scroller.querySelectorAll('.dga-sec')];
      const index = heads.findIndex((n) => n.textContent.includes(${JSON.stringify(anchorText)}));
      if (index < 0) return null;
      const target = heads[index].getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      scroller.scrollTo({ top: Math.max(0, target - 16) });
      // 等一帧后再量，避免用滚动前的坐标
      return 'pending';
    })()`)
    await new Promise((resolve) => setTimeout(resolve, 500))
    clip = await evaluate(`(() => {
      const scroller = document.querySelector('.dga-scroll');
      const heads = [...scroller.querySelectorAll('.dga-sec')];
      const index = heads.findIndex((n) => n.textContent.includes(${JSON.stringify(anchorText)}));
      if (index < 0) return null;
      const sr = scroller.getBoundingClientRect();
      const top = heads[index].getBoundingClientRect().top;
      const next = heads[index + 1] ? heads[index + 1].getBoundingClientRect().top : scroller.getBoundingClientRect().bottom;
      return JSON.stringify({ x: Math.max(0, sr.left - 4), y: Math.max(0, top - 12), width: Math.min(sr.width + 8, 1200), height: Math.min(next - top + 8, 2200) });
    })()`)
    await new Promise((resolve) => setTimeout(resolve, 700))
  }
  const bounds = await evaluate(`(() => {
    const root = document.querySelector('.dga-root');
    const r = root.getBoundingClientRect();
    // 按内容实际高度裁剪，避免底部留一大片空白
    let height = r.height;
    const scroller = document.querySelector('.dga-scroll');
    const last = scroller && scroller.lastElementChild;
    if (last) {
      const lr = last.getBoundingClientRect();
      height = Math.min(r.height, Math.max(600, lr.bottom - r.top + 12));
    }
    return JSON.stringify({ x: 0, y: 0, width: Math.round(r.width), height: Math.round(height) });
  })()`)
  const box = clip ? JSON.parse(clip) : JSON.parse(bounds)
  const result = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale: 1 },
  })
  if (!result.result?.data) throw new Error('capture failed: ' + name)
  const file = join(outDir, name + '.png')
  writeFileSync(file, Buffer.from(result.result.data, 'base64'))
  console.log(name + ' → ' + box.width + '×' + box.height)
}

await shot('overview', 'tab-overview.html')
await shot('character', 'tab-characters.html')
await shot('gacha', 'tab-gacha.html')
await shot('gacha-records', 'tab-gacha.html', '五星记录（最新在前）')
await shot('weapons', 'tab-weapons.html', null, '图鉴')

ws.close()
server.close()
try {
  spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
} catch {
  /* ignore */
}
console.log('输出目录: ' + outDir)
