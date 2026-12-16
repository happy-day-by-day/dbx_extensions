/** 每个工作台独占的刷新作用域；初始化、切库或卸载时 invalidate 作废所有在途操作。 */
export function createRefreshScope() {
  let generation = 0
  return {
    /** 撤销旧任务，不取消宿主已经收到的请求。 */
    invalidate() { generation++ },
    /** 同步取得本轮资格，等待目录后仅允许仍有效的任务执行；返回后也用 active 检查后续异步结果。 */
    begin<T>(check: () => Promise<T> | undefined) {
      const id = ++generation
      const active = () => generation === id
      return { active, preflight: async () => {
        const value = await check()
        return active() ? { value } : null
      } }
    }
  }
}
