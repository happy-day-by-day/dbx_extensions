<script lang="ts">
  import { onMount } from 'svelte'
  import { getBridge } from '../../lib/bridge'
  import { clearOffline } from '../../lib/offline'
  import { maskUuids } from '../../lib/display/masking'
  import type { PluginContext } from '../../lib/types'
  import { modalFocus } from '../modalFocus'

  /** 清理确认弹窗接收单库或全部缓存目标，同步期间由 blocked 禁止执行。 */
  let { targets, all = false, blocked = false, onclose, oncleared }: {
    targets: { context: PluginContext; connectionName: string }[]; all?: boolean; blocked?: boolean;
    onclose: () => void; oncleared: (context: PluginContext) => void
  } = $props()
  let busy = $state(false), error = $state('')
  let completed = $state(new Set<number>())
  let failures = $state<{ database: string; connectionName: string; message: string }[]>([])
  const remaining = $derived(targets.length - completed.size)
  /** 等待当前清理结束后才允许关闭，确保各库结果可见。 */
  function close() { if (!busy) onclose() }
  onMount(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); close() }
    }
    document.addEventListener('keydown', escape, true)
    return () => document.removeEventListener('keydown', escape, true)
  })
  /** 按确认时的列表逐库删除缓存并通知上层，重试时跳过已成功的目标。 */
  async function clear() {
    if (busy || blocked) return
    busy = true; error = ''; failures = []
    const bridge = getBridge()
    if (!bridge) {
      error = '本地缓存服务暂不可用，缓存已保留'
      busy = false
      return
    }
    for (const [index, target] of targets.entries()) {
      if (completed.has(index)) continue
      try {
        await clearOffline(bridge, target.context)
      } catch (err) {
        failures = [...failures, {
          database: target.context.database || '默认数据库', connectionName: target.connectionName,
          message: maskUuids(err instanceof Error ? err.message : String(err))
        }]
        continue
      }
      completed = new Set(completed).add(index)
      oncleared(target.context)
    }
    busy = false
    if (failures.length) {
      error = `已清理 ${completed.size} 个数据库，${failures.length} 个清理失败；失败项的原缓存已保留，可重试。`
      return
    }
    onclose()
  }
</script>

<div class="modal-mask">
  <div class="modal-panel clear-dialog" role="dialog" aria-modal="true" aria-labelledby="clear-cache-title" aria-describedby="clear-cache-description" tabindex="-1" use:modalFocus>
    <h2 id="clear-cache-title">{all ? '清理全部本地缓存？' : '清除本地缓存？'}</h2>
    {#if all}
      <p class="clear-warning">将清理全部 {targets.length} 个数据库的文档缓存，不受当前搜索或筛选影响。</p>
    {:else}
      <dl><dt>数据库</dt><dd>{targets[0].context.database || '默认数据库'}</dd><dt>连接</dt><dd>{targets[0].connectionName}</dd></dl>
    {/if}
    <p id="clear-cache-description">清理后将移除{all ? '这些数据库' : '此库'}的本地文档和最后成功同步时间，保留列表记录。此操作无法撤销，需要时可打开文档，点击「刷新」重新生成缓存。数据库中的数据不受影响。</p>
    {#if busy}<p role="status">正在清理，已完成 {completed.size} / {targets.length} 个数据库…</p>{/if}
    {#if blocked}<p class="clear-error" role="alert">请等待当前文档同步完成后再清理。</p>{/if}
    {#if error}<div class="clear-error" role="alert"><p>{error}</p>{#if failures.length}<ul>{#each failures as failure}<li>{failure.database}（{failure.connectionName}）：{failure.message}</li>{/each}</ul>{/if}</div>{/if}
    <footer><button class="btn" disabled={busy} onclick={close}>{completed.size ? '关闭' : '取消'}</button><button class="btn clear-confirm" disabled={busy || blocked} onclick={() => void clear()}>{busy ? '正在清理…' : failures.length ? `重试剩余 ${remaining} 项` : all ? '确认清理全部缓存' : '清除缓存'}</button></footer>
  </div>
</div>

<style>
  .clear-dialog { width: 420px; padding: 20px; }
  h2 { margin: 0 0 16px; font-size: 15px; }
  dl { display: grid; grid-template-columns: auto minmax(0,1fr); gap: 6px 12px; font-size: 12px; }
  dt { color: var(--muted); } dd { margin: 0; overflow-wrap: anywhere; }
  p { color: var(--muted); font-size: 12px; line-height: 1.8; }
  .clear-error { color: var(--danger); overflow-wrap: anywhere; }
  .clear-warning, .clear-error p { color: var(--danger); }
  .clear-warning { font-weight: 600; }
  .clear-error ul { padding-left: 18px; font-size: 12px; line-height: 1.8; }
  footer { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 20px; }
  .clear-confirm { color: #fff; background: #c52d3a; border-color: #c52d3a; }
  .clear-confirm:hover:not(:disabled) { background: #a9232e; border-color: #a9232e; }
</style>
