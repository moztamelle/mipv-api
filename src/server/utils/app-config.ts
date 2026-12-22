import fs from 'fs'
import path from 'path'

/** Configuração que muda sem publicar (config.json na raiz do projecto). Relida quando muda. */
export interface AppConfig {
  appVersion: string
  publicoAlvo: {
    jovens: { idadeMin: number; idadeMax: number }
    criancas: { idadeMax: number }
  }
  contactos: Record<string, string>
}

const DEFAULT: AppConfig = {
  appVersion: '1.0',
  publicoAlvo: { jovens: { idadeMin: 13, idadeMax: 35 }, criancas: { idadeMax: 12 } },
  contactos: {},
}

const file = path.join(__dirname, '../../../config.json')
let cache: AppConfig = DEFAULT
let loadedAt = 0

export const getAppConfig = (): AppConfig => {
  try {
    const mtime = fs.statSync(file).mtimeMs
    if (mtime !== loadedAt) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      cache = { ...DEFAULT, ...parsed, publicoAlvo: { ...DEFAULT.publicoAlvo, ...parsed.publicoAlvo } }
      loadedAt = mtime
    }
  } catch (error) {
    console.error('[config] config.json inválido ou em falta; a usar a última versão válida.', error)
  }
  return cache
}
