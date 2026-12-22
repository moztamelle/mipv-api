// Tem de ser o primeiro import: define o fuso horário antes de qualquer data ser usada
import './timezone'
import 'dotenv/config'
import { initDB } from './server/database/connection'
import { app } from './server/server'
import { getAppConfig } from './server/utils/app-config'
import startSchedulers from './server/utils/schedulers'
import { ensureStorage } from './server/utils/storage/storage'

getAppConfig()
ensureStorage()

// A porta só abre depois de a base de dados responder: se ficar preso aqui, a API corre mas nunca responde
console.log('[arranque] A ligar à base de dados…')
initDB()
  .then(() => {
    console.log('[arranque] Base de dados pronta.')
    startSchedulers()
    const port = Number(process.env.PORT) || 3040
    const server = app.listen(port, () => {
      console.log(`API a ouvir na porta ${port}`, server.address())
    })
    server.on('error', (error) => {
      console.error(`[arranque] Não foi possível abrir a porta ${port}:`, error.message)
      process.exit(1)
    })
  })
  .catch((error) => {
    console.error('[arranque] Falhou a ligação à base de dados:', error?.message ?? error)
    process.exit(1)
  })
