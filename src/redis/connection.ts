import 'dotenv/config'
import IORedis from 'ioredis'

const connection = new IORedis({
  host: process.env.REDIS_HOST || 'localhost',
  port: Number(process.env.REDIS_PORT) || 6379,
  password: process.env.REDIS_PASSWORD || undefined,
  maxRetriesPerRequest: null,
  lazyConnect: true,
})

// Sem este ouvinte, um erro de ligação derrubava o processo
connection.on('error', (error) => console.error('[redis] Erro de ligação:', error?.message ?? error))

/** Prefixo das chaves do BullMQ: separa estas filas das de outras apps no mesmo Redis. */
export const REDIS_PREFIX = process.env.REDIS_PREFIX || 'mipv'
export const PUSH_QUEUE = 'push'

export interface PushJob {
  token: string
  title: string
  body: string
  data?: Record<string, string>
}

export default connection
