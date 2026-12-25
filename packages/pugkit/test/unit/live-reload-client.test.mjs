import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../../client/live-reload.js', import.meta.url), 'utf8')

function openPage() {
  let connection
  class FakeEventSource extends EventTarget {
    constructor() {
      super()
      connection = this
      this.close = vi.fn()
    }
    emit(type) {
      this[`on${type}`]?.()
      this.dispatchEvent(new Event(type))
    }
  }
  const window = Object.assign(new EventTarget(), { scrollX: 0, scrollY: 0 })
  const location = { pathname: '/', reload: vi.fn() }
  const document = { currentScript: { getAttribute: () => null } }

  new Function('window', 'document', 'location', 'EventSource', source)(window, document, location, FakeEventSource)

  return { window, location, connection }
}

describe('ライブリロードの接続', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('dev が止まっても、表示中のページを読み直さない', () => {
    const { location, connection } = openPage()
    connection.emit('open')

    connection.emit('error')
    vi.advanceTimersByTime(10_000)

    expect(location.reload).not.toHaveBeenCalled()
  })

  it('繋ぎ直したら、切れていた間の変更を取り直す', () => {
    const { location, connection } = openPage()
    connection.emit('open')
    expect(location.reload).not.toHaveBeenCalled()

    connection.emit('error')
    connection.emit('open')

    expect(location.reload).toHaveBeenCalledOnce()
    expect(connection.close).toHaveBeenCalledBefore(location.reload)
  })

  it('最初の接続に失敗しても、繋がったら変更を取り直す', () => {
    const { location, connection } = openPage()

    connection.emit('error')
    connection.emit('open')

    expect(location.reload).toHaveBeenCalledOnce()
  })

  /** ファイルのダウンロードや mailto でも beforeunload は起きるが、ページは残る */
  it('beforeunload だけでは接続を閉じない', () => {
    const { window, connection } = openPage()

    window.dispatchEvent(new Event('beforeunload'))

    expect(connection.close).not.toHaveBeenCalled()
  })

  /** 同じ相手への接続は6本まで。残すと、数ページ移動しただけで次のページを取りに行けなくなる */
  it('ページを離れたら接続を閉じる', () => {
    const { window, connection } = openPage()

    window.dispatchEvent(new Event('pagehide'))

    expect(connection.close).toHaveBeenCalled()
  })

  it('戻る操作で復元されたら、離れていた間の変更を取り直す', () => {
    const { window, location } = openPage()

    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }))
    expect(location.reload).not.toHaveBeenCalled()

    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    expect(location.reload).toHaveBeenCalledOnce()
  })
})
