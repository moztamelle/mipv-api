import type { CorsOptions } from 'cors'

/**
 * Origens (sites) que podem chamar a API a partir do navegador: o localhost (desenvolvimento) e o
 * que estiver em CORS_ORIGINS no .env, separados por vírgulas (ex.: o domínio do site da igreja).
 * A app móvel não envia Origin e não é afectada.
 */
const LOCALHOST = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/

const extraOrigins = () =>
  (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/$/, ''))
    .filter(Boolean)

export const isAllowedOrigin = (origin: string | undefined): boolean => {
  if (!origin) return true
  const clean = origin.replace(/\/$/, '')
  return LOCALHOST.test(clean) || extraOrigins().includes(clean)
}

export const corsOptions: CorsOptions = {
  origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
}
