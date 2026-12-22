import fs from 'fs'
import path from 'path'
import pgPromise from 'pg-promise'

const pgp = pgPromise()

// DATE (1082) como texto 'AAAA-MM-DD': sem conversão para Date nem mudanças de fuso
pgp.pg.types.setTypeParser(1082, (value: string) => value)

const envMs = (name: string, fallback: number): number => {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}

export const poolConfig = {
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: envMs('DB_CONNECTION_TIMEOUT_MS', 10_000),
  statement_timeout: envMs('DB_STATEMENT_TIMEOUT_MS', 15_000),
  idle_in_transaction_session_timeout: envMs('DB_IDLE_TX_TIMEOUT_MS', 30_000),
  // Hora de Maputo em todas as sessões: as colunas TIMESTAMP guardam a hora local
  options: '-c TimeZone=Africa/Maputo',
}

const db = pgp(poolConfig)

const sqlFile = (name: string) =>
  fs.readFileSync(path.join(__dirname, '../../../resources/sql', name), 'utf8')

/**
 * Aplica o esquema (db-structure.sql) e as migrações (updates.sql) a cada arranque, numa só
 * transacção. Os dois ficheiros são idempotentes. Se falhar, a API continua sem as alterações.
 */
export const initDB = async () => {
  try {
    await db.tx(async (t) => {
      await t.none("SET LOCAL lock_timeout = '5s'")
      await t.any(sqlFile('db-structure.sql'))
      await t.any(sqlFile('updates.sql'))
    })
    console.log('Actualizações da base de dados aplicadas.')
  } catch (err: any) {
    console.error('Erro ao aplicar as actualizações da base de dados:', err?.message ?? err)
  }
}

export type DbTask = pgPromise.ITask<object>
export { pgp }
export default db
