import { NextFunction, Request, RequestHandler, Response } from 'express'
import { HandleResponse } from '../authentication/http/http-responses'

/** Envolve um controller assíncrono: um erro inesperado vira 500 em vez de deixar o pedido pendurado. */
export const wrap =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch((error) => {
      console.error(`[${req.method} ${req.originalUrl}]`, error)
      if (!res.headersSent) new HandleResponse(req, res).serverError('Ocorreu um erro inesperado.')
    })
  }
