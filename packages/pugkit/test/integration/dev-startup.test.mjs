import { describe, expect, it, onTestFinished } from 'vitest'
import net from 'node:net'
import { FileWatcher } from '../../core/watcher.mjs'
import { createTempProject, listFiles, minimalProjectFiles, createTestBuilder } from '../helpers/project.mjs'
import { DEV_CACHE_MARKER } from '../../utils/file.mjs'
import { serverAddress } from '../../config/defaults.mjs'

/**
 * dev 起動時の初期化。
 * 「どのディレクトリを作り直すか」「何を先に生成しておくか」の結線を固定する。
 * 引数の取り違えは削除対象を変えてしまうため、単体の resetDevCache だけでは守れない。
 */
/** 本番と同じく Builder 経由でタスクを実行する口を渡す */
const runTaskOf = builder => (name, options) => builder.runTask(name, options)

async function startWatcher(files = minimalProjectFiles()) {
  const project = await createTempProject({
    ...files,
    'public/robots.txt': 'User-agent: *\n',
    'src/assets/icons/arrow.svg':
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>\n'
  })
  const builder = await createTestBuilder(project.root, 'development')
  // start() はキャッシュを消す前にポートの空きを確認する。
  // 0 なら OS 割り当てになるので、並列実行しても既定ポートを取り合わない
  builder.context.config.server.port = 0
  const watcher = new FileWatcher(builder.context, runTaskOf(builder))

  await watcher.start()
  // builder.watch() を通していないので builder.close() は watcher を知らない。
  // 監視の停止はここで別に登録する（常駐リソースの破棄は createTestBuilder が持つ）
  onTestFinished(() => watcher.stop())

  return { project, context: builder.context, watcher, runTask: runTaskOf(builder) }
}

describe('dev サーバーの起動', () => {
  it('dev キャッシュを作り直して目印を残す', async () => {
    const { context } = await startWatcher()

    expect(await listFiles(context.paths.outputRoot)).toContain(DEV_CACHE_MARKER)
  })

  it('前回セッションの残骸を配信しない', async () => {
    const project = await createTempProject(minimalProjectFiles())
    // 1回目のセッションが作った古い生成物
    const builder1 = await createTestBuilder(project.root, 'development')
    builder1.context.config.server.port = 0
    const watcher1 = new FileWatcher(builder1.context, runTaskOf(builder1))
    await watcher1.start()
    await watcher1.stop()
    await project.write({ [`${builder1.context.paths.outputRoot}/stale.css`]: 'body{}' })

    const builder2 = await createTestBuilder(project.root, 'development')
    builder2.context.config.server.port = 0
    const watcher2 = new FileWatcher(builder2.context, runTaskOf(builder2))
    await watcher2.start()
    onTestFinished(() => watcher2.stop())

    expect(await listFiles(builder2.context.paths.outputRoot)).not.toContain('stale.css')
  })

  it('ポートが使用中なら、dev キャッシュを作り直す前に中止する', async () => {
    const { project, context, watcher } = await startWatcher()
    await watcher.stop()
    await project.write({ [`${context.paths.outputRoot}/previous.css`]: 'body{}' })

    const blocker = net.createServer()
    await new Promise(resolve => blocker.listen(0, serverAddress(context.config).host, resolve))
    onTestFinished(() => new Promise(resolve => blocker.close(resolve)))
    const { port } = blocker.address()

    const builder = await createTestBuilder(project.root, 'development')
    builder.context.config.server.port = port

    await expect(builder.watch()).rejects.toThrow(String(port))
    expect(await listFiles(context.paths.outputRoot)).toContain('previous.css')
  })

  it('build の出力先には触れない', async () => {
    const { project } = await startWatcher()

    expect(await listFiles(project.path('dist'))).toEqual([])
  })

  it('HTML 以外のアセットを起動時に用意する（出力先が空でも表示できるように）', async () => {
    const { context } = await startWatcher()
    const output = await listFiles(context.paths.outputRoot)

    expect(output).toContain('assets/css/style.css')
    expect(output).toContain('assets/js/main.js')
    expect(output).toContain('assets/icons.svg') // スプライト
    expect(output).toContain('robots.txt') // public のコピー
  })

  it('HTML は事前生成しない（リクエスト時ビルド + メモリ配信のため）', async () => {
    const { context } = await startWatcher()

    expect((await listFiles(context.paths.outputRoot)).filter(f => f.endsWith('.html'))).toEqual([])
  })
})

describe('dev の差分ビルド', () => {
  // 「作り直されたか」は出力ファイルの mtime で観測する。
  // 内容の一致だけ見ると、全ビルドに退行しても気づけない
  const mtimeOf = async (context, name) =>
    (await import('node:fs/promises').then(f => f.stat(`${context.paths.outputRoot}/${name}`))).mtimeMs

  const multiEntryProject = () =>
    minimalProjectFiles({
      'src/assets/css/_vars.scss': '$c: red;\n',
      'src/assets/css/style.scss': "@use 'vars';\n.a { color: vars.$c; }\n",
      'src/assets/css/other.scss': '.b { color: blue; }\n'
    })

  it('Sass のパーシャル変更では依存するエントリだけ作り直す', async () => {
    const { project, context, runTask } = await startWatcher(multiEntryProject())
    const read = name => import('node:fs/promises').then(f => f.readFile(`${context.paths.outputRoot}/${name}`, 'utf8'))
    const otherBefore = await mtimeOf(context, 'assets/css/other.css')

    await new Promise(r => setTimeout(r, 10)) // mtime の解像度を確保する
    await project.write({ 'src/assets/css/_vars.scss': '$c: green;\n' })
    await runTask('sass', { changed: project.path('src/assets/css/_vars.scss') })

    expect(await read('assets/css/style.css')).toContain('green')
    // 依存していないエントリは触られない
    expect(await mtimeOf(context, 'assets/css/other.css')).toBe(otherBefore)
  })

  it('Sass のエントリ変更では他のエントリを作り直さない', async () => {
    const { project, context, runTask } = await startWatcher(multiEntryProject())
    const read = name => import('node:fs/promises').then(f => f.readFile(`${context.paths.outputRoot}/${name}`, 'utf8'))
    const otherBefore = await mtimeOf(context, 'assets/css/other.css')

    await new Promise(r => setTimeout(r, 10))
    // 目印に色名を使わない。Lightning CSS は dev でも色を短い表記に正規化するため、
    // 書いた文字列がそのまま出力に現れるとは限らない
    await project.write({ 'src/assets/css/style.scss': '.rebuilt { margin: 7px; }\n' })
    await runTask('sass', { changed: project.path('src/assets/css/style.scss') })

    expect(await read('assets/css/style.css')).toContain('.rebuilt')
    expect(await mtimeOf(context, 'assets/css/other.css')).toBe(otherBefore)
  })

  it('JS の変更を出力に反映する', async () => {
    const { project, context, runTask } = await startWatcher()

    await project.write({ 'src/assets/js/main.js': 'console.log("updated")\n' })
    await runTask('script', { changed: project.path('src/assets/js/main.js') })

    const js = await import('node:fs/promises').then(f =>
      f.readFile(`${context.paths.outputRoot}/assets/js/main.js`, 'utf8')
    )
    expect(js).toContain('updated')
  })
})

describe('依存で決める差分ビルド', () => {
  /**
   * 「_」始まりかどうかはファイル名の規約であって依存関係ではない。
   * tokens.scss のように「それ自体エントリで、かつ他からも @use される」
   * 共有ファイルは名前では見分けられず、名前で判断すると反映されない。
   */
  // 変数の値には色名を使わない。Lightning CSS が短い表記へ正規化するため、
  // 「書いた文字列が出力にあるか」で伝播を確かめられなくなる
  const sharedEntryProject = () =>
    minimalProjectFiles({
      'src/assets/css/tokens.scss': '$gap: 3px;\n.tokens { --x: 1; }\n',
      'src/assets/css/style.scss': "@use 'tokens';\n.a { margin: tokens.$gap; }\n"
    })

  const readCss = (context, name) =>
    import('node:fs/promises').then(f => f.readFile(`${context.paths.outputRoot}/assets/css/${name}`, 'utf8'))

  it('「_」が付かない共有ファイルの変更を、参照しているエントリに反映する', async () => {
    const { project, context, runTask } = await startWatcher(sharedEntryProject())

    await project.write({ 'src/assets/css/tokens.scss': '$gap: 9px;\n.tokens { --x: 2; }\n' })
    await runTask('sass', { changed: project.path('src/assets/css/tokens.scss') })

    expect(await readCss(context, 'style.css')).toContain('9px')
  })

  it('「_」ディレクトリ配下のパーシャルでも反映する', async () => {
    const { project, context, runTask } = await startWatcher(
      minimalProjectFiles({
        'src/assets/css/_mixins/tone.scss': '$c: red;\n',
        'src/assets/css/style.scss': "@use '_mixins/tone';\n.a { color: tone.$c; }\n"
      })
    )

    await project.write({ 'src/assets/css/_mixins/tone.scss': '$c: green;\n' })
    await runTask('sass', { changed: project.path('src/assets/css/_mixins/tone.scss') })

    expect(await readCss(context, 'style.css')).toContain('green')
  })
})

describe('壊れたアセットがあるとき', () => {
  /**
   * 起動後に同じファイルを壊してもサーバーは死なず、ログを出して動き続ける。
   * 起動時だけ中止するのは非対称で、しかも dev キャッシュを作り直した後に落ちるため、
   * 「エラーを直そうとして dev を起動しても起動しない」状態になる。
   */
  const outputOf = async context => listFiles(context.paths.outputRoot)

  it('SCSS が壊れていても起動して他のアセットは揃う', async () => {
    const { context } = await startWatcher(minimalProjectFiles({ 'src/assets/css/style.scss': '.a { color: red;\n' }))

    expect(await outputOf(context)).toContain('assets/js/main.js')
  })

  it('JS が壊れていても起動して他のアセットは揃う', async () => {
    const { context } = await startWatcher(minimalProjectFiles({ 'src/assets/js/main.js': 'const x = ;\n' }))

    expect(await outputOf(context)).toContain('assets/css/style.css')
  })

  it('壊れたまま起動しても、直して保存すれば出力に現れる', async () => {
    const { project, context, runTask } = await startWatcher(
      minimalProjectFiles({ 'src/assets/css/style.scss': '.a { color: red;\n' })
    )
    expect(await outputOf(context)).not.toContain('assets/css/style.css')

    await project.write({ 'src/assets/css/style.scss': '.a { color: rebeccapurple; }\n' })
    await runTask('sass', { changed: project.path('src/assets/css/style.scss') })

    expect(await outputOf(context)).toContain('assets/css/style.css')
  })
})

describe('監視の対象', () => {
  /**
   * 除外の判定を絶対パスに当てると、プロジェクトを置いた場所の名前しだいで監視が丸ごと死ぬ。
   * 「.」始まりを一律に除外すると、public のドットファイル（.well-known 等）が、
   * 起動時にコピーされるのに以後の変更だけ検知されない、という非対称になる。
   */
  // start() は chokidar の初期走査の完了を待たない。待たずに書き込むと
  // 監視が始まる前の変更になり、イベントが届かないことがある
  const untilWatching = watcher => new Promise(resolve => watcher.watcher.once('ready', resolve))
  const WATCH_TIMEOUT = { timeout: 5000 }

  it('public のドットファイルの変更を検知する', async () => {
    const { project, context, watcher } = await startWatcher(
      minimalProjectFiles({ 'public/.well-known/acme-challenge/token': 'v1\n' })
    )
    await untilWatching(watcher)
    const served = () =>
      import('node:fs/promises').then(f =>
        f.readFile(`${context.paths.outputRoot}/.well-known/acme-challenge/token`, 'utf8')
      )
    expect((await served()).trim()).toBe('v1')

    await project.write({ 'public/.well-known/acme-challenge/token': 'v2\n' })

    await expect.poll(async () => (await served()).trim(), WATCH_TIMEOUT).toBe('v2')
  })

  it('node_modules と .git の中は監視しない', async () => {
    const { project, watcher } = await startWatcher(
      minimalProjectFiles({ 'src/node_modules/x/index.js': '', 'public/.git/HEAD': '', 'public/.gitkeep': '' })
    )
    await untilWatching(watcher)
    const watched = Object.keys(watcher.watcher.getWatched())

    expect(watched).toContain(project.path('src'))
    expect(watched).not.toContain(project.path('src/node_modules'))
    expect(watched).not.toContain(project.path('public/.git'))
    expect(watcher.watcher.getWatched()[project.path('public')]).toContain('.gitkeep')
  })

  it.each([
    '.pugkit-hidden-',
    'example.github.io-',
    'my-node_modules-'
  ])('%s で始まるディレクトリに置いたプロジェクトでも監視できる', async prefix => {
    const project = await createTempProject(minimalProjectFiles(), { prefix })
    const builder = await createTestBuilder(project.root, 'development')
    builder.context.config.server.port = 0
    const watcher = new FileWatcher(builder.context, runTaskOf(builder))
    await watcher.start()
    onTestFinished(() => watcher.stop())
    await untilWatching(watcher)

    const page = project.path('src/index.pug')
    builder.context.cache.setPageHtml(page, '<html></html>')

    await project.write({ 'src/index.pug': 'extends /_partials/_layout.pug\nblock content\n  h1 Edited\n' })

    // 変更が届いていればキャッシュが無効化されている
    await expect.poll(() => builder.context.cache.getPageHtml(page), WATCH_TIMEOUT).toBeUndefined()
  })
})
