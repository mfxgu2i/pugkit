import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { rm } from 'node:fs/promises'
import sharp from 'sharp'
import { createTempProject, createTestBuilder, minimalProjectFiles } from '../helpers/project.mjs'

/**
 * 保存・追加・削除が、監視から配信までつながって反映されること。
 *
 * どのページを無効化するかといった細かい分岐は watcher-invalidation.test.mjs が見る。
 * あちらはハンドラを直接呼ぶので、結線が切れていても通る。
 */
const WAIT = { timeout: 5000, interval: 20 }

const jpeg = (width, height) =>
  sharp({ create: { width, height, channels: 3, background: '#123' } })
    .jpeg()
    .toBuffer()

// macOS は監視の数が多いと、ファイル変更の通知を届けないことがある。
// ここで守るのは通知の後の結線なので、chokidar をポーリングにして取りこぼしを無くす
beforeEach(() => {
  vi.stubEnv('CHOKIDAR_USEPOLLING', '1')
  vi.stubEnv('CHOKIDAR_INTERVAL', '20')
})
afterEach(() => {
  vi.unstubAllEnvs()
})

async function startDev(files = {}) {
  const project = await createTempProject(minimalProjectFiles({ 'public/.keep': '', ...files }))
  const builder = await createTestBuilder(project.root, 'development')
  builder.context.config.server.port = 0

  // builder.watch() は初期走査の完了を待たない。返ってから ready を待つと、
  // 先に発火していて届かないことがあるので、監視ができた時点で待ち受ける
  const startWatching = builder.tasks.watch
  let ready
  builder.registerTask('watch', async (...args) => {
    const watcher = await startWatching(...args)
    ready = new Promise(resolve => watcher.watcher.once('ready', resolve))
    return watcher
  })
  await builder.watch()
  await ready

  const get = (path, options) => fetch(`http://localhost:${builder.context.server.port}${path}`, options)
  return {
    project,
    get,
    body: async path => (await get(path)).text(),
    status: async path => (await get(path)).status
  }
}

describe('保存した変更が、次に取得したページに出る', () => {
  it('Pug を保存すると、ブラウザに知らせて新しい HTML を返す', async () => {
    const dev = await startDev()
    expect(await dev.body('/')).toContain('<h1>Home</h1>')

    const controller = new AbortController()
    onTestFinished(() => controller.abort())
    const { body } = await dev.get('/__pugkit_sse', { signal: controller.signal })
    let received = ''
    body
      .pipeThrough(new TextDecoderStream())
      .pipeTo(new WritableStream({ write: chunk => void (received += chunk) }))
      .catch(() => {})

    await dev.project.write({ 'src/index.pug': 'h1 Edited\n' })

    await expect.poll(() => received, WAIT).toContain('event: reload\ndata: html\n\n')
    expect(await dev.body('/')).toContain('<h1>Edited</h1>')
  })

  it.each(['src', 'public'])('%s の画像を差し替えると、HTML の寸法も変わる', async dir => {
    const image = `${dir}/assets/img/hero.jpg`
    const dev = await startDev({
      'pugkit.config.mjs': 'export default { build: { image: { sourceDensity: 1 } } }\n',
      'src/index.pug': "- const info = imageInfo('/assets/img/hero.jpg')\nimg(src=info.src, width=info.width)\n",
      [image]: await jpeg(80, 60)
    })
    expect(await dev.body('/')).toContain('width="80"')

    await dev.project.write({ [image]: await jpeg(40, 30) })

    await expect.poll(() => dev.body('/'), WAIT).toContain('width="40"')
  })
})

describe('追加したファイルは配信され、削除したファイルは配信されなくなる', () => {
  it.each([
    ['src/assets/css/added.scss', '.added { margin: 7px; }\n', '/assets/css/added.css'],
    ['src/assets/js/added.js', 'document.title = "added"\n', '/assets/js/added.js'],
    ['src/assets/added.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"></svg>\n', '/assets/added.svg'],
    ['public/added.txt', 'added\n', '/added.txt']
  ])('%s', async (source, content, url) => {
    const dev = await startDev()
    expect(await dev.status(url)).toBe(404)

    await dev.project.write({ [source]: content })
    await expect.poll(() => dev.status(url), WAIT).toBe(200)

    await rm(dev.project.path(source))
    await expect.poll(() => dev.status(url), WAIT).toBe(404)
  })
})
