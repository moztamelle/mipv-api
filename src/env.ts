import 'dotenv/config'
import { getAppConfig } from './server/utils/app-config'

/** Variáveis de ambiente usadas em vários módulos (sem arrancar nada ao importar). */
export const ENV_VARS = {
  appName: process.env.APP_NAME || 'MIPV',
  churchName: process.env.CHURCH_NAME || 'Ministério Internacional Palavra de Vida',
  appUrl: process.env.APP_URL ?? '',
  database: process.env.DATABASE_URL ?? '',
  get config() {
    return getAppConfig()
  },
}
