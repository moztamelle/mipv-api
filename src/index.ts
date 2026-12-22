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

initDB().then(() => {
  startSchedulers()
  const port = Number(process.env.PORT) || 3040
  app.listen(port, () => {
    console.log(`API a ouvir na porta ${port}`)
  })
})
