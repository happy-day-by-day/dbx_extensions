import { expect, it } from 'vitest'
import { createRefreshScope } from './refreshScope'

it('切库后旧目录检查迟到也不能继续，新库任务仍有效', async () => {
  const scope = createRefreshScope()
  let finish!: () => void
  const first = scope.begin(() => new Promise<void>(r => { finish = r }))
  const result = first.preflight()
  scope.invalidate()
  const second = scope.begin(async () => 'ready')
  expect(await second.preflight()).toEqual({ value: 'ready' })
  finish()
  expect(await result).toBeNull()
  expect(second.active()).toBe(true)
  scope.invalidate()
  expect(second.active()).toBe(false)
})
