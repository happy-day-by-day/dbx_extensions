<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte'
  import type { DbTable } from '../../lib/dialects/entities'
  import { tableSearchKey } from '../../lib/display/columnSearch'
  import Icon from './Icon.svelte'

  /** 按文档顺序展示已选表，以 Schema 和表名组成的唯一键通知父组件跳转。 */
  let { tables, currentKey, onjump }: {
    tables: DbTable[]; currentKey: string; onjump: (key: string) => void
  } = $props()
  let container: HTMLDivElement
  let trigger: HTMLButtonElement
  let menu = $state<HTMLDivElement>()
  let open = $state(false)
  let position = $state({ left: 0, top: 0, width: 0, height: 320 })
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  const currentIndex = $derived(Math.max(0, tables.findIndex(table => key(table) === currentKey)))
  const current = $derived(tables[currentIndex])
  /** 使用目录的选表键区分不同 Schema 下的同名表。 */
  const key = (table: DbTable) => tableSearchKey(table.table_schema, table.table_name)
  /** 为菜单生成展示名称，Schema 为空时仅显示表名。 */
  const name = (table: DbTable) => `${table.table_schema ? `${table.table_schema}.` : ''}${table.table_name}`

  /** 鼠标重新进入或组件卸载时取消待执行的收起操作。 */
  function cancelClose() { clearTimeout(closeTimer) }
  /** 收起菜单，键盘退出和选表后按需将焦点交还入口。 */
  function close(restoreFocus = false) {
    cancelClose()
    open = false
    if (restoreFocus) trigger?.focus({ preventScroll: true })
  }
  /** 根据入口位置和视口剩余高度计算弹层尺寸，最大高度为 320 像素。 */
  function placeMenu() {
    const rect = trigger.getBoundingClientRect()
    position = { left: rect.left, top: rect.bottom + 4, width: rect.width, height: Math.max(0, Math.min(320, window.innerHeight - rect.bottom - 12)) }
  }
  /** 按显示顺序返回可聚焦选项，菜单未挂载时返回空列表。 */
  function choices() { return menu ? [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')] : [] }
  /** 展开后将指定索引的表滚到菜单中间，只有键盘操作需要移动焦点。 */
  async function show(focus = false, index = currentIndex) {
    cancelClose()
    if (!open) {
      placeMenu()
      open = true
      await tick()
      if (!open || !menu) return
      const option = choices()[index]
      if (option) menu.scrollTop = Math.max(0, option.offsetTop - menu.clientHeight / 2 + option.offsetHeight / 2)
    }
    if (focus && open) choices()[index]?.focus({ preventScroll: true })
  }
  /** 延迟收起以便鼠标跨过入口和菜单的间隙，键盘焦点仍在选项上时保持展开。 */
  function leave() {
    cancelClose()
    closeTimer = setTimeout(() => {
      if (!container?.contains(document.activeElement) || document.activeElement === trigger) close()
    }, 150)
  }
  /** 选中目标后先收起菜单，再通知文档定位到对应表。 */
  function choose(table: DbTable) {
    close(true)
    onjump(key(table))
  }
  /** 在入口使用方向键展开并聚焦当前表，Escape 收起菜单。 */
  function triggerKey(event: KeyboardEvent) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      void show(true, currentIndex)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      close()
    }
  }
  /** 方向键循环移动焦点，Home 和 End 定位首尾，Escape 仅关闭本层菜单。 */
  function menuKey(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    const options = choices(), index = options.indexOf(document.activeElement as HTMLButtonElement)
    let target: number
    if (event.key === 'ArrowDown') target = (index + 1) % options.length
    else if (event.key === 'ArrowUp') target = (index - 1 + options.length) % options.length
    else if (event.key === 'Home') target = 0
    else if (event.key === 'End') target = options.length - 1
    else return
    event.preventDefault()
    options[target]?.focus({ preventScroll: true })
    options[target]?.scrollIntoView({ block: 'nearest' })
  }
  onMount(() => {
    const observer = new ResizeObserver(() => { if (open) placeMenu() })
    observer.observe(trigger)
    return () => observer.disconnect()
  })
  onDestroy(cancelClose)
</script>

<svelte:window
  onpointerdown={(event) => { if (open && event.target instanceof Node && !container.contains(event.target)) close() }}
  onresize={() => { if (open) placeMenu() }} />

<div class="table-jump" role="group" aria-label="已选表跳转" bind:this={container}
  onpointerenter={(event) => { if (event.pointerType === 'mouse') void show() }}
  onpointerleave={leave}
  onfocusout={(event) => { if (!(event.relatedTarget instanceof Node) || !container.contains(event.relatedTarget)) close() }}>
  <button class="jump-trigger" bind:this={trigger} aria-label="跳转到已选表" aria-haspopup="menu" aria-expanded={open}
    title={current ? `${name(current)}${current.table_comment ? ` · ${current.table_comment}` : ''}` : ''}
    onclick={() => void show(true)} onkeydown={triggerKey}>
    <span class="trigger-label">{currentIndex + 1}. {current ? name(current) : ''}{current?.table_comment ? ` · ${current.table_comment}` : ''}</span>
    <Icon name="down" size={12} />
  </button>
  {#if open}
    <div class="jump-menu" role="menu" aria-label="已选表" tabindex="-1" bind:this={menu} onkeydown={menuKey}
      style:left={`${position.left}px`} style:top={`${position.top}px`} style:width={`${position.width}px`} style:max-height={`${position.height}px`}>
      {#each tables as table, index (key(table))}
        <button class="jump-option" role="menuitemradio" aria-checked={key(table) === currentKey} tabindex="-1"
          title={`${name(table)}${table.table_comment ? ` · ${table.table_comment}` : ''}`} onclick={() => choose(table)}>
          <span class="option-number">{index + 1}</span>
          <span class="option-text"><span class="option-name">{name(table)}</span>{#if table.table_comment}<span class="option-comment">{table.table_comment}</span>{/if}</span>
          {#if key(table) === currentKey}<Icon name="check" size={13} />{/if}
        </button>
      {/each}
    </div>
  {/if}
</div>

<style>
  .table-jump { flex: 1; width: 0; min-width: 0; max-width: 520px; }
  .jump-trigger { display: flex; align-items: center; gap: 6px; width: 100%; padding: 4px 5px; border: 1px solid var(--border); border-radius: 4px; background: var(--panel); color: var(--text); text-align: left; cursor: pointer; }
  .trigger-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 11px var(--mono); }
  .jump-trigger:hover, .jump-trigger[aria-expanded="true"] { border-color: var(--accent); }
  .jump-trigger:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .jump-menu { position: fixed; z-index: 30; overflow-y: auto; overscroll-behavior: contain; padding: 3px; border: 1px solid var(--border); border-radius: 5px; background: var(--panel); box-shadow: 0 5px 18px #0002; }
  .jump-option { display: flex; align-items: center; gap: 7px; width: 100%; min-height: 29px; padding: 5px 6px; border: 0; border-radius: 3px; background: transparent; color: var(--text); text-align: left; cursor: pointer; }
  .jump-option:hover, .jump-option:focus-visible { outline: none; background: var(--bg); }
  .jump-option[aria-checked="true"] { color: var(--accent); background: var(--accent-weak); }
  .jump-option:focus-visible { box-shadow: inset 0 0 0 1px var(--accent); }
  .option-number { flex: none; min-width: 2ch; color: var(--muted); font: 10px var(--mono); text-align: right; }
  .option-text { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 8px; }
  .option-name { min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 11px var(--mono); }
  .option-comment { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: 11px; }
</style>
