import { NextFunction, Request, Response } from 'express'
import multer from 'multer'
import { HandleResponse } from '../../authentication/http/http-responses'

/** Uma imagem (JPG/PNG/WebP) até 5 MB, em memória, no campo indicado. */
export const uploadImage = (field: string) => {
  const handler = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => cb(null, /^image\/(jpeg|png|webp)$/.test(file.mimetype)),
  }).single(field)

  return (req: Request, res: Response, next: NextFunction) =>
    handler(req as any, res as any, (error: unknown) => {
      if (error) {
        const tooBig = (error as { code?: string }).code === 'LIMIT_FILE_SIZE'
        return new HandleResponse(req, res).badRequest(
          tooBig ? 'A imagem pode ter no máximo 5 MB.' : 'Não foi possível ler a imagem.'
        )
      }
      next()
    })
}

/** Um documento até 20 MB, em memória. O formato confere-se depois, pela extensão e pelo conteúdo. */
export const uploadDocumento = (req: Request, res: Response, next: NextFunction) =>
  multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }).single('ficheiro')(req as any, res as any, (error: unknown) => {
    if (error) {
      const tooBig = (error as { code?: string }).code === 'LIMIT_FILE_SIZE'
      return new HandleResponse(req, res).badRequest({ ficheiro: tooBig ? 'O ficheiro pode ter no máximo 20 MB.' : 'Não foi possível ler o ficheiro.' })
    }
    next()
  })
