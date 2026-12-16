import { loadOffline, supportsDefaultDocument, type OfflineDocument } from './offline'
import { loadRecent, type RecentConnection } from './recent'
import type { DbxBridge, HostConnection, PluginContext } from './types'
import { cleanConnectionName, connectionLabel } from './connectionLabels'
import { getAdapter, normalizeDbType } from './dialects/registry'
import { runConcurrentQueue } from './store'
import { discoverBatchTargets } from './batchRefresh'
import { maskUuids } from './display/masking'

/** 文档选择器中按连接聚合的数据库来源，合并宿主目录和本地记录。 */
export interface ResourceConnection {
  connectionId: string
  name: string
  dbType: string
  databases: string[]
  lastUsed: number
  /** 宿主报告的连接状态，缺失时隐藏状态标签。 */
  connected?: boolean
  /** 是否额外展示以空库名为键的默认会话文档。 */
  defaultDatabase?: boolean
}

// 同一连接的历史数据库归到一行；当前上下文的名称和类型优先于历史记录。
export function groupConnections(recent: RecentConnection[], context: PluginContext = {}): ResourceConnection[] {
  const groups = new Map<string, ResourceConnection>()
  for (const entry of [...recent].sort((a, b) => b.ts - a.ts)) {
    let group = groups.get(entry.connectionId)
    if (!group) {
      group = { connectionId: entry.connectionId, name: cleanConnectionName(entry.name, entry.connectionId), dbType: entry.dbType, databases: [], lastUsed: entry.ts }
      groups.set(entry.connectionId, group)
    }
    if (!group.name) group.name = cleanConnectionName(entry.name, entry.connectionId)
    if (!group.dbType) group.dbType = entry.dbType
    if (entry.database && !group.databases.includes(entry.database)) group.databases.push(entry.database)
    if (!entry.database && supportsDefaultDocument(group.dbType)) group.defaultDatabase = true
  }
  if (context.connectionId) {
    const active = groups.get(context.connectionId) ?? { connectionId: context.connectionId, name: '', dbType: '', databases: [], lastUsed: 0 }
    active.name = cleanConnectionName(context.name, context.connectionId) || active.name
    active.dbType = context.dbType || active.dbType
    if (!context.database && supportsDefaultDocument(active.dbType)) active.defaultDatabase = true
    if (context.database) active.databases = [context.database, ...active.databases.filter((database) => database !== context.database)]
    groups.delete(active.connectionId)
    return [active, ...groups.values()]
  }
  return [...groups.values()]
}

export interface DocumentResource {
  key: string
  connection: ResourceConnection
  database: string
}

/** 将连接展开为逐库文档，合并刷新结果后排除系统库，跨连接同名库分别保留。 */
export function documentResources(connections: ResourceConnection[], refreshed?: { connectionId: string; databases: string[] }): DocumentResource[] {
  return connections.flatMap((connection) => {
    const databases = refreshed?.connectionId === connection.connectionId
      ? mergeDatabases(connection.databases, refreshed.databases) : connection.databases
    const adapter = getAdapter(connection.dbType)
    // Historical entries and recovered snapshot indexes can predate discovery
    // exclusions. Apply the same policy before rendering or reading summaries.
    return (connection.defaultDatabase ? [...databases, ''] : databases)
      .filter((database) => !adapter?.isSystemDatabase?.(database))
      .map((database) => ({ key: JSON.stringify([connection.connectionId, database]), connection, database }))
  })
}

export function mergeDatabases(known: string[], available: string[]): string[] {
  return [...new Set([...known, ...available].filter(Boolean))]
}

export function connectionMatches(connection: ResourceConnection, keyword: string): boolean {
  const query = keyword.trim().toLocaleLowerCase()
  return !query || [connectionLabel(connection), connection.name, connection.dbType, ...connection.databases].some((value) => value.toLocaleLowerCase().includes(query))
}

// 最近库名仅用于展示，不代表 Host 中仍有对应会话。列表读取只使用当前上下文或连接默认会话。
export function currentSessionDatabase(context: PluginContext, connectionId: string): string | undefined {
  return context.connectionId === connectionId ? context.database || undefined : undefined
}

// 用户点击数据库时确认精确目标会话；失败保留在选择器，不切换或隐式连接其他数据库。
export async function verifyDatabaseSession(bridge: DbxBridge, connectionId: string, database?: string): Promise<void> {
  await bridge.queryData({ connectionId, ...(database ? { database } : {}), sql: 'SELECT 1', maxRows: 1 })
}

/** 文档列表使用的单库本地快照摘要，独立于实时连接状态。 */
export interface DocumentCacheSummary {
  /** 完整、部分、缺失和读取失败，读取失败时保留重试入口。 */
  state: 'ready' | 'partial' | 'missing' | 'error'
  error?: string
  tableCount: number
  cachedTableCount: number
  lastSyncedAt: number | null
}

/** 逐表核对快照时间、元数据告警和字段数量，返回缓存完整性与上次成功同步时间。 */
export function summarizeDocumentCache(doc: OfflineDocument | null): DocumentCacheSummary {
  if (!doc) return { state: 'missing', tableCount: 0, cachedTableCount: 0, lastSyncedAt: null }
  const entries = doc.catalog.tables.map((table) => doc.details[JSON.stringify([table.table_schema, table.table_name])])
  const count = entries.filter(Boolean).length
  const complete = !doc.catalog.truncated && entries.every((entry, i) => entry && entry.savedAt >= doc.savedAt
    && !entry.value.warnings?.length && entry.value.columns.length === doc.catalog.tables[i].column_count)
  return { state: complete ? 'ready' : 'partial', tableCount: entries.length, cachedTableCount: count, lastSyncedAt: doc.lastSyncedAt ?? null }
}

/** 单库读取失败时保留其入口和错误，不影响同批其他数据库。 */
async function readSummary(bridge: DbxBridge, connection: ResourceConnection, database: string): Promise<DocumentCacheSummary> {
  try { return summarizeDocumentCache(await loadOffline(bridge, { connectionId: connection.connectionId, database, dbType: normalizeDbType(connection.dbType) })) }
  catch (error) { return { ...summarizeDocumentCache(null), state: 'error', error: `${connection.name} / ${database || '默认数据库'}：${String(error)}` } }
}

/** 从本地历史和当前上下文恢复文档入口及缓存摘要，离线时也可读取。 */
export async function loadLocalDocumentList(bridge: DbxBridge | null, context: PluginContext = {}) {
  const recent = await loadRecent(bridge)
  const documents = documentResources(groupConnections(recent, context))
  const cacheEntries = new Map<string, DocumentCacheSummary>()
  if (bridge?.capabilities?.storage) {
    await runConcurrentQueue(documents, async ({ key, connection, database }) => {
      cacheEntries.set(key, await readSummary(bridge, connection, database))
    }, { concurrency: 4 })
  }
  return { recent, cacheEntries }
}

/** 合并离线快照、宿主配置和已连接会话的库目录。需要明确库名的连接只生成有名称的库条目；未连接且无已知库名时返回连接提示。 */
export async function loadDocumentList(bridge: DbxBridge | null, context: PluginContext = {}, shouldContinue = () => true) {
  const [local, host] = await Promise.allSettled([
    loadLocalDocumentList(bridge, context),
    bridge?.capabilities?.connectionsApi && bridge.getConnections ? bridge.getConnections() : Promise.resolve(null)
  ])
  const issues: string[] = []
  const recent = local.status === 'fulfilled' ? local.value.recent : []
  const cacheEntries = local.status === 'fulfilled' ? new Map(local.value.cacheEntries) : new Map<string, DocumentCacheSummary>()
  if (local.status === 'rejected') issues.push(`本地缓存列表读取失败：${String(local.reason instanceof Error ? local.reason.message : local.reason)}`)
  const known = documentResources(groupConnections(recent, context))
  const entries: RecentConnection[] = known.filter((document) => {
    const cached = cacheEntries.get(document.key)
    return cached && cached.state !== 'missing'
  }).map(({ connection, database }) => ({
    connectionId: connection.connectionId, name: connection.name, dbType: connection.dbType,
    database, ts: recent.find((entry) => entry.connectionId === connection.connectionId && entry.database === database)?.ts ?? 0
  }))
  const hostDocumentKeys = new Set<string>()
  const hostConnections: HostConnection[] = host.status === 'fulfilled' ? host.value ?? [] : []
  /** 登记宿主提供的非系统库，供清理缓存后判断是否保留入口。 */
  const addHostDatabase = (connection: HostConnection, database?: string) => {
    const prior = known.find((document) => document.connection.connectionId === connection.connectionId)?.connection
    const type = connection.dbType || prior?.dbType || (context.connectionId === connection.connectionId ? context.dbType : '') || ''
    if (database && getAdapter(type)?.isSystemDatabase?.(database)) return
    hostDocumentKeys.add(JSON.stringify([connection.connectionId, database ?? '']))
    entries.push({
      connectionId: connection.connectionId, name: connection.name || prior?.name || '', dbType: type,
      database: database || null, ts: prior?.lastUsed ?? 0
    })
  }
  for (const connection of hostConnections) addHostDatabase(connection, connection.database)
  if (host.status === 'rejected') issues.push(`DBX 连接列表读取失败：${String(host.reason instanceof Error ? host.reason.message : host.reason)}`)
  if ((host.status === 'rejected' || host.value === null) && context.connectionId) {
    addHostDatabase({ connectionId: context.connectionId, name: context.name ?? '', dbType: context.dbType ?? '', connected: false }, context.database)
  } else {
    const active = hostConnections.find((connection) => connection.connectionId === context.connectionId && connection.connected)
    if (active && context.database) addHostDatabase(active, context.database)
  }
  if (bridge && hostConnections.length && shouldContinue()) {
    const discovered = await discoverBatchTargets(bridge, known, {
      connections: hostConnections, context, shouldContinue,
      onIssue: (issue) => issues.push(`${issue.name}：${issue.message.replace('本连接未加入批量任务', '已保留缓存和宿主提供的数据库')}`)
    })
    for (const target of discovered) {
      const connection = hostConnections.find((connection) => connection.connectionId === target.connectionId)!
      addHostDatabase(connection, target.database)
    }
  }
  const connections = groupConnections(entries, { ...context, database: undefined }).map((connection) => {
    const current = hostConnections.find((entry) => entry.connectionId === connection.connectionId)
    const defaultKey = JSON.stringify([connection.connectionId, ''])
    const defaultState = cacheEntries.get(defaultKey)?.state
    return {
      ...connection,
      name: cleanConnectionName(current?.name, connection.connectionId) || connection.name,
      dbType: current?.dbType || connection.dbType,
      connected: current?.connected,
      defaultDatabase: supportsDefaultDocument(current?.dbType || connection.dbType) && (
        (defaultState !== undefined && defaultState !== 'missing')
        || (!connection.databases.length && hostDocumentKeys.has(defaultKey))
      )
    }
  }).filter((connection) => connection.databases.length || connection.defaultDatabase)
  const documents = documentResources(connections)
  if (bridge?.capabilities?.storage) {
    await runConcurrentQueue(documents.filter((document) => !cacheEntries.has(document.key)), async ({ key, connection, database }) => {
      cacheEntries.set(key, await readSummary(bridge, connection, database))
    }, { concurrency: 4 })
  }
  for (const document of documents) if (!cacheEntries.has(document.key)) cacheEntries.set(document.key, summarizeDocumentCache(null))
  for (const summary of cacheEntries.values()) if (summary.error) issues.push(summary.error)
  const listed = new Set(connections.map((connection) => connection.connectionId))
  const unnamedDisconnected = hostConnections.filter((connection) => !connection.connected && !connection.database
    && getAdapter(connection.dbType)?.listDatabases && !listed.has(connection.connectionId))
    .map((connection) => maskUuids(cleanConnectionName(connection.name, connection.connectionId) || '未命名连接'))
  return { connections, cacheEntries, hostDocumentKeys, issues: issues.map(maskUuids), unnamedDisconnected }
}
