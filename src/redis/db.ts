import 'dotenv/config'
import pgPromise from 'pg-promise'

// Pool pequeno: este processo só apaga tokens mortos
const db = pgPromise()({
  connectionString: process.env.DATABASE_URL,
  max: 2,
  connectionTimeoutMillis: 10_000,
})

export const deleteFcmToken = async (token: string) => {
  try {
    await db.none('DELETE FROM fcm_tokens WHERE token = $1', [token])
  } catch (error) {
    console.error('[push] Não foi possível apagar o token:', error)
  }
}
