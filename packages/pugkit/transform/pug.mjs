import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import pug from 'pug'

function compile(content, { filename, basedir }, compileDebug) {
  const result = pug.compileClientWithDependenciesTracked(content, {
    filename,
    basedir,
    compileDebug,
    inlineRuntimeFunctions: true
  })

  // eslint-disable-next-line no-new-func
  const template = new Function('locals', result.body + '; return template(locals);')

  return {
    template,
    dependencies: result.dependencies || []
  }
}

/**
 * compileDebug は行番号の代入文を行間に挟むため、`-` の行をまたぐ JS の意味が変わる。
 * 出力には使わず、失敗した場所を調べるときだけ通す。ループが終わらなくなることもあるので、
 * 時間の上限を付けられる vm で動かす
 */
function locateError(error, content, options, locals) {
  try {
    const render = () => compile(content, options, true).template(locals)
    runInNewContext('render()', { render }, { timeout: 1000 })
  } catch (located) {
    if (located.message?.endsWith(error.message)) return located
  }
  return error
}

export function compilePug(content, options) {
  const { template, dependencies } = compile(content, options, false)

  return {
    dependencies,
    template(locals) {
      try {
        return template(locals)
      } catch (error) {
        throw locateError(error, content, options, locals)
      }
    }
  }
}

export async function compilePugFile(filePath, options) {
  const content = await readFile(filePath, 'utf8')
  return compilePug(content, { filename: filePath, ...options })
}
