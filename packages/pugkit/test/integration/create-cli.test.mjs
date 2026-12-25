import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createTempProject } from '../helpers/project.mjs'

const CLI = fileURLToPath(new URL('../../../create-pugkit-house/cli/index.mjs', import.meta.url))

describe('対話できない環境での create-pugkit-house', () => {
  it('空でないディレクトリには何も作らず、理由を出して 1 で終わる', async () => {
    const project = await createTempProject({ 'memo.txt': 'x' })

    const { status, stderr } = spawnSync(process.execPath, [CLI, '.'], {
      cwd: project.root,
      input: '',
      encoding: 'utf8'
    })

    expect(status).toBe(1)
    expect(stderr).toContain('not empty')
    expect(readdirSync(project.root)).toEqual(['memo.txt'])
  })
})
