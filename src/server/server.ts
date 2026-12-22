import cors from 'cors'
import express from 'express'
import helmet from 'helmet'
import authRouter from './authentication/route'
import {
  routerAdmin,
  routerAnuncios,
  routerDepartamentos,
  routerDocumentos,
  routerEventos,
  routerFamilia,
  routerFcm,
  routerFiliais,
  routerMembresia,
  routerMembros,
  routerMensagens,
  routerMultimedia,
  routerNotificacoes,
  routerServicos,
  routerUtils,
} from './routes'
import { corsOptions } from './shared/cors'

export const app = express()

// O IP real do cliente (limites de tentativas) vem do proxy (Apache/Nginx) em X-Forwarded-For
const trustProxy = process.env.TRUST_PROXY ?? 'loopback'
app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy)

// TEMPORÁRIO (diagnóstico no servidor): mostra cada pedido que chega e quando acaba. Retirar depois.
// Não mostra cabeçalhos: o Authorization leva a palavra-passe.
app.use((req, res, next) => {
  const inicio = Date.now()
  console.log(`[pedido] ${new Date().toISOString()} ${req.method} ${req.originalUrl} de ${req.ip} origem=${req.headers.origin ?? '-'}`)
  res.on('finish', () => console.log(`[pedido] ${req.method} ${req.originalUrl} -> ${res.statusCode} em ${Date.now() - inicio} ms`))
  res.on('close', () => {
    if (!res.writableFinished) console.log(`[pedido] ${req.method} ${req.originalUrl} -> ligação fechada sem resposta`)
  })
  next()
})

app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } }))
app.use(cors(corsOptions))
app.use(express.json({ limit: '1mb' }))

app.use('/api/user', authRouter)
app.use('/api/filiais', routerFiliais)
app.use('/api/departamentos', routerDepartamentos)
app.use('/api/documentos', routerDocumentos)
app.use('/api/servicos', routerServicos)
app.use('/api/familia', routerFamilia)
app.use('/api/membresia', routerMembresia)
app.use('/api/membros', routerMembros)
app.use('/api/mensagens', routerMensagens)
app.use('/api/multimedia', routerMultimedia)
app.use('/api/anuncios', routerAnuncios)
app.use('/api/eventos', routerEventos)
app.use('/api/notificacoes', routerNotificacoes)
app.use('/api/fcm-tokens', routerFcm)
app.use('/api/admin', routerAdmin)
app.use('/api', routerUtils)

app.use((req, res) => {
  res.status(404).json({ status: 'NOT_FOUND', details: 'Rota não encontrada.', path: req.path })
})
