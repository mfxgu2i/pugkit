import { describe, it, expect, onTestFinished } from 'vitest'
import { execFile, spawn } from 'node:child_process'
import net from 'node:net'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { resolve, dirname } from 'node:path'
import { createTempProject, minimalProjectFiles } from '../helpers/project.mjs'

/**
 * CLI の終了コードとオプションの受け渡しは、これを通らないと確かめられない。
 * 公開 API は結果を返すか投げるだけで、プロセスを終わらせないため。
 */

const run = promisify(execFile)
const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '../../cli/index.mjs')

const EXIT_TIMEOUT_MS = 15000

/** @returns {{ code: number | 'timeout', stdout: string, stderr: string }} */
async function pugkit(cwd, args) {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], {
      cwd,
      timeout: EXIT_TIMEOUT_MS,
      // dev は SIGTERM を受けると 0 で終わるので、既定のままだと居座っても成功に見える
      killSignal: 'SIGKILL'
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return {
      code: error.killed ? 'timeout' : (error.code ?? 1),
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? ''
    }
  }
}

const project = files =>
  createTempProject({
    'package.json': '{"name":"fixture","type":"module"}',
    'pugkit.config.mjs': 'export default {}',
    ...files
  })

describe('pugkit check の終了コード', () => {
  it('違反があれば 1、無ければ 0', async () => {
    const broken = await project({ 'dist/index.html': '<a href="/nowhere/">x</a>' })
    const clean = await project({ 'dist/index.html': '<a href="/about/">x</a>', 'dist/about/index.html': '<p>a</p>' })

    const [failed, passed] = await Promise.all([
      pugkit(broken.root, ['check', 'references']),
      pugkit(clean.root, ['check', 'references'])
    ])

    expect(failed.code).toBe(1)
    expect(failed.stdout).toContain('/nowhere/')

    expect(passed.code).toBe(0)
    expect(passed.stdout).toContain('no problems found')
  })

  it('知らない検査項目は中止する', async () => {
    const p = await project({ 'dist/index.html': '<p>x</p>' })

    const { code, stderr } = await pugkit(p.root, ['check', 'referencs'])

    expect(code).toBe(1)
    expect(stderr).toContain('referencs')
    expect(stderr).toContain('references')
  })

  it('出力先が無ければ中止する', async () => {
    const p = await project({})

    const { code, stderr } = await pugkit(p.root, ['check'])

    expect(code).toBe(1)
    expect(stderr).toContain('pugkit build')
  })

  it('知らないコマンドは中止する。dev サーバーを起動しない', async () => {
    // 位置引数を廃止したので、綴り違いは既定コマンド（dev）に落ちる
    const p = await project({ 'dist/index.html': '<p>x</p>' })

    const { code, stdout, stderr } = await pugkit(p.root, ['chekc'])

    expect(code).toBe(1)
    expect(stderr).toContain('chekc')
    expect(stdout).not.toContain('http://')
  })
})

describe('pugkit build', () => {
  it('失敗したら 1 で終わる', async () => {
    const p = await createTempProject(minimalProjectFiles({ 'src/index.pug': 'extends /_missing.pug\n' }))

    const { code, stderr } = await pugkit(p.root, ['build'])

    expect(code).toBe(1)
    expect(stderr).toContain('_missing.pug')
  })

  it('--site-url を出力に使い、0 で終わる', async () => {
    const p = await createTempProject(minimalProjectFiles({ 'src/index.pug': 'p= Builder.url.href\n' }))

    const { code } = await pugkit(p.root, ['build', '--site-url', 'https://cli.example.com/'])

    expect(code).toBe(0)
    expect(await p.read('dist/index.html')).toContain('https://cli.example.com/')
  })
})

describe('pugkit dev', () => {
  function startDev(cwd, args) {
    const child = spawn(process.execPath, [CLI, ...args], { cwd })
    const closed = new Promise(resolve => child.once('close', resolve))
    onTestFinished(() => {
      child.kill('SIGKILL')
      return closed
    })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => (output += chunk))
    return { child, output: () => output }
  }

  it('--port が整数でなければ、起動せずに 1 で終わる', async () => {
    const p = await createTempProject(minimalProjectFiles())

    const { code, stdout, stderr } = await pugkit(p.root, ['--port', 'abc'])

    expect(code).toBe(1)
    expect(stderr).toContain('--port')
    expect(stdout).not.toContain('http://')
  })

  it('--port と --host は設定より優先される', async () => {
    const blocker = net.createServer()
    await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => new Promise(resolve => blocker.close(resolve)))
    const { port } = blocker.address()
    const p = await createTempProject(
      minimalProjectFiles({
        'pugkit.config.mjs': `export default { server: { port: ${port}, host: 'localhost' } }\n`
      })
    )

    const dev = startDev(p.root, ['--port', '0', '--host', '127.0.0.1'])

    await expect.poll(dev.output, { timeout: EXIT_TIMEOUT_MS }).toContain('Running at http://127.0.0.1:')
  })

  // Windows の kill() はシグナルを届けずに強制終了する
  it.skipIf(process.platform === 'win32')(
    'SIGTERM を受けたら 0 で終わる',
    async () => {
      const p = await createTempProject(minimalProjectFiles())
      const dev = startDev(p.root, ['--port', '0'])
      await expect.poll(dev.output, { timeout: EXIT_TIMEOUT_MS }).toContain('Running at')

      dev.child.kill('SIGTERM')

      await expect.poll(() => dev.child.exitCode, { timeout: EXIT_TIMEOUT_MS }).toBe(0)
    },
    EXIT_TIMEOUT_MS * 2 + 5000
  )
})
