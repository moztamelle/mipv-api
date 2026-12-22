import { Request, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'
import { getAppConfig } from '../utils/app-config'
import { filePath } from '../utils/storage/storage'

/** GET /api/config — versão mínima da app, contactos e regras do público-alvo. */
export const config = (req: Request, res: Response) => new HandleResponse(req, res).sucess(getAppConfig())

/** GET /api/file/:name — fotos e cartazes. */
export const file = (req: Request, res: Response) => {
  const full = filePath(String(req.params.name))
  if (!full) return new HandleResponse(req, res).notFound('Ficheiro não encontrado.')
  res.setHeader('Cache-Control', 'public, max-age=604800, immutable')
  return res.sendFile(full)
}
