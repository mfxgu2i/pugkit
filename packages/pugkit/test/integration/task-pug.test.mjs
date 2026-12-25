import { describe, expect, it, beforeEach } from 'vitest'
import { buildPageHtml, pugTask } from '../../tasks/pug.mjs'
import { BuildContext } from '../../core/context.mjs'
import { defaultConfig } from '../../config/defaults.mjs'
import { createTempProject, listFiles, createTestBuilder } from '../helpers/project.mjs'

/**
 * ページ1枚のレンダリング。dev の遅延ビルドと production のフルビルドが共用する。
 */
let project

function createContext(mode) {
  const config = structuredClone(defaultConfig)
  config.root = project.root
  return new BuildContext(config, mode)
}

beforeEach(async () => {
  project = await createTempProject({
    'src/_partials/_layout.pug': 'doctype html\nhtml\n  body\n    block content\n',
    'src/index.pug': 'extends /_partials/_layout.pug\nblock content\n  h1 Hello\n  p= Builder.url.pathname\n'
  })
})

describe('buildPageHtml', () => {
  it('dev が返す HTML は production が書き出す HTML と一致する', async () => {
    await pugTask(createContext('production'))
    const written = await project.read('dist/index.html')

    const built = await buildPageHtml(project.path('src/index.pug'), createContext('development'))

    expect(built).toBe(written)
  })

  it('テンプレートの依存関係をグラフに記録する', async () => {
    const context = createContext('development')
    const page = project.path('src/index.pug')
    await buildPageHtml(page, context)

    expect(context.graph.getAffectedParents(project.path('src/_partials/_layout.pug'))).toContain(page)
  })

  it('dev ではコンパイル済みテンプレートをキャッシュする', async () => {
    const context = createContext('development')
    const page = project.path('src/index.pug')
    await buildPageHtml(page, context)

    expect(context.cache.getPugTemplate(page)).toBeDefined()
  })

  it('production ではテンプレートをキャッシュしない', async () => {
    const context = createContext('production')
    const page = project.path('src/index.pug')
    await buildPageHtml(page, context)

    expect(context.cache.getPugTemplate(page)).toBeUndefined()
  })

  it('コンパイルエラーは投げる', async () => {
    await project.write({ 'src/broken.pug': 'extends /_partials/_missing.pug\n' })

    await expect(buildPageHtml(project.path('src/broken.pug'), createContext('development'))).rejects.toThrow()
  })

  it('実行時エラーには、起きたファイルと行を添える', async () => {
    await project.write({
      'src/_mixins/_Card.pug': 'mixin Card(item)\n  .card\n    p= item.title.name\n',
      'src/broken.pug': 'include /_mixins/_Card\n+Card({})\n'
    })

    const error = await buildPageHtml(project.path('src/broken.pug'), createContext('development')).catch(e => e)

    expect(error.message).toContain(`${project.path('src/_mixins/_Card.pug')}:3`)
    expect(error.message).toContain('Cannot read properties of undefined')
  })

  /** 場所を調べる実行では `-` の行をまたぐ JS の意味が変わり、止まらなくなったり別のエラーになったりする */
  it.each([
    ['ループが終わらなくなる', '- var i = 0\n- while (i < 3)\n- i++\np= missing.value\n'],
    ['構文エラーになる', '- var o = {\n- a: 1\n- }\np= missing.value\n']
  ])('場所を調べられないときは元のエラーを返す: %s', async (_, source) => {
    await project.write({ 'src/broken.pug': source })

    const error = await buildPageHtml(project.path('src/broken.pug'), createContext('production')).catch(e => e)

    expect(error.message).toBe("Cannot read properties of undefined (reading 'value')")
  })

  /** compileDebug を常に有効にすると、行間に代入文が挟まってこの2つが変わる */
  it('「-」の行をまたぐ JS の意味を変えない', async () => {
    await project.write({
      'src/inline.pug': "- var x = 'before'\n- if (false)\n- x = 'after'\np= x\n- var o = {\n- a: 1\n- }\np= o.a\n"
    })

    const html = await buildPageHtml(project.path('src/inline.pug'), createContext('production'))

    expect(html).toContain('<p>before</p>')
    expect(html).toContain('<p>1</p>')
  })

  // ビルド中に変更が入ったら、古いソースから作った結果は
  // キャッシュにもグラフにも残してはいけない（残ると次の無効化で拾えなくなる）
  it('ビルド中に無効化されたらテンプレートを保存しない', async () => {
    const context = createContext('development')
    const page = project.path('src/index.pug')

    const pending = buildPageHtml(page, context)
    context.cache.invalidatePageHtml(page)
    await pending

    expect(context.cache.getPugTemplate(page)).toBeUndefined()
  })

  it('ビルド中に無効化されたら依存グラフを書き換えない', async () => {
    const context = createContext('development')
    const page = project.path('src/index.pug')
    const partial = project.path('src/_partials/_layout.pug')

    const pending = buildPageHtml(page, context)
    context.cache.invalidatePageHtml(page)
    await pending

    expect(context.graph.getAffectedParents(partial)).toEqual([])
  })
})

describe('pugTask', () => {
  it('アンダースコア始まりのファイルはページとして出力しない', async () => {
    await project.write({ 'src/_draft.pug': 'p draft\n' })

    await pugTask(createContext('production'))

    const output = await listFiles(project.path('dist'))
    expect(output).toContain('index.html')
    expect(output).not.toContain('_draft.html')
  })
})

describe('依存グラフの更新', () => {
  /**
   * ページをビルドし直すとき消してよいのは「そのページが持つ依存」だけ。
   * 「そのページに依存している側」は他のファイルが持つ情報なので、
   * 消すと相手を作り直すまで復元されず、変更が反映されなくなる。
   *
   * ページでもあり他から include もされるファイル（共通の断片をページとしても
   * 公開している等）で差が出る。
   */
  it('ページを作り直しても、そのページに依存する側の記録を消さない', async () => {
    const project = await createTempProject({
      'package.json': '{"name":"graph","type":"module"}',
      'pugkit.config.mjs': 'export default {}\n',
      'src/shared.pug': 'p SHARED\n',
      'src/page.pug': 'doctype html\nhtml\n  body\n    include shared.pug\n'
    })
    const builder = await createTestBuilder(project.root, 'development')
    const { context } = builder
    const shared = project.path('src/shared.pug')

    // page が shared に依存していることを記録させる
    await buildPageHtml(project.path('src/page.pug'), context)
    expect(context.graph.getAffectedParents(shared)).toContain(project.path('src/page.pug'))

    // shared 自身をページとしてビルドし直す
    await buildPageHtml(shared, context)

    // page が shared に依存している記録は残っていなければならない
    expect(context.graph.getAffectedParents(shared)).toContain(project.path('src/page.pug'))
  })
})
