import { Socket } from 'node:net'
import pg, {
  type Client,
  type PoolClient,
  type QueryResult,
  type QueryResultRow,
} from 'pg'
import type { RuntimeConfig } from './config.js'

const { Client: PgClient, Pool } = pg

type DatabaseOptions = {
  /** 请求级检查使用单个短生命周期 Client。 */
  ephemeral?: boolean
}

/**
 * 最小数据库抽象只暴露参数化查询和事务。
 * 业务模块不能取得连接池本身，从而避免自行拼接连接或绕过事务上下文。
 */
export type Queryable = {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<T>>
}

/**
 * node-postgres 默认由 DNS 决定 IPv4/IPv6。某些网络只开放 IPv6，
 * 因此创建一个自定义 Socket，把 pg 的 connect(port, host) 调用
 * 转为带 family 选项的连接；TLS 仍使用原主机名完成证书校验。
 */
function socketFactory(family: 4 | 6) {
  return () => {
    const socket = new Socket()
    const nativeConnect = socket.connect.bind(socket)
    socket.connect = ((port: number, host: string) =>
      nativeConnect({ port, host, family })) as typeof socket.connect
    return socket
  }
}

export class Database {
  private readonly pool?: InstanceType<typeof Pool>
  private readonly client?: Client
  private clientConnected = false

  constructor(config: RuntimeConfig, options: DatabaseOptions = {}) {
    if (!config.database) {
      throw new Error('DATABASE_URL 缺失，SellYond API 无法启动')
    }
    const connection = { connectionString: config.database.url }
    const clientConfig = {
      ...connection,
      ssl: config.databaseSsl
        ? {
          rejectUnauthorized: config.databaseSslVerify,
          ...(config.databaseSslCa ? { ca: config.databaseSslCa } : {}),
        }
        : undefined,
      application_name: 'sellyond-api',
      ...(config.databaseIpFamily
        ? { stream: socketFactory(config.databaseIpFamily) }
        : {}),
      connectionTimeoutMillis: 10_000,
      // 数据库代理可能关闭空闲 TCP 连接；保留网络层探测，避免复用失效 socket。
      keepAliveInitialDelayMillis: 10_000,
    }

    if (options.ephemeral) {
      this.client = new PgClient(clientConfig)
      return
    }

    this.pool = new Pool({
      ...clientConfig,
      max: config.environment === 'production' ? 10 : 5,
      idleTimeoutMillis: 30_000,
      // 使用少量连接后主动重建，降低代理侧连接老化造成的断线概率。
      maxUses: config.environment === 'production' ? 100 : 20,
    })
    // pg 会在空闲连接遭遇网络错误时通过 Pool 的 error 事件通知；监听后让连接池淘汰坏连接并继续服务。
    this.pool.on('error', (error: Error & { code?: string }) => {
      console.warn('[database_pool_idle_client_error]', { code: error.code ?? 'unknown' })
    })
  }

  private async queryable(): Promise<InstanceType<typeof Pool> | Client> {
    if (this.pool) return this.pool
    if (!this.client) throw new Error('数据库客户端未初始化')
    if (!this.clientConnected) {
      await this.client.connect()
      this.clientConnected = true
    }
    return this.client
  }

  /** 执行参数化 SQL；业务层只传入值，不拼接用户输入。 */
  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values: readonly unknown[] = [],
  ) {
    const queryable = await this.queryable()
    return queryable.query<T>(text, [...values])
  }

  /**
   * 在单一连接中执行事务。回调抛出异常时自动回滚，
   * 用于组织创建、成员变更、授权码兑换等需要原子性的场景。
   */
  async transaction<T>(callback: (client: Queryable) => Promise<T>): Promise<T> {
    if (this.client) {
      const client = this.client
      await this.queryable()
      try {
        await client.query('begin')
        const result = await callback(client)
        await client.query('commit')
        return result
      } catch (error) {
        await client.query('rollback').catch(() => undefined)
        throw error
      }
    }

    if (!this.pool) throw new Error('数据库连接池未初始化')
    const client: PoolClient = await this.pool.connect()
    try {
      await client.query('begin')
      const result = await callback(client)
      await client.query('commit')
      return result
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  }

  async ping() {
    const queryable = await this.queryable()
    await queryable.query('select 1')
  }

  async close() {
    if (this.client) {
      if (this.clientConnected) await this.client.end()
      this.clientConnected = false
      return
    }
    if (this.pool) await this.pool.end()
  }
}
