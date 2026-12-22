import { Router } from 'express'
import { wrap } from '../shared/async-handler'
import { uploadImage } from '../shared/middlewares/upload'
import user from './controller'
import { authentication, authenticationAllowTemporary } from './middlewares'
import * as schemas from './schema'
import validation from './validation'

const body = (schema: Parameters<typeof validation.validateRequest>[1]) => validation.validateRequest('body', schema)

const authRouter = Router()

authRouter.post('/signup', body(schemas.signup), wrap(user.signup))
authRouter.post(
  '/confirmation',
  validation.validateRequest('query', schemas.confirmationQueries),
  body(schemas.confirmation),
  wrap(user.confirmation)
)
authRouter.post('/resend', wrap(user.resendCode))
authRouter.post('/authentication', body(schemas.authentication), wrap(user.authentication))
authRouter.post('/recover', wrap(user.recover))
authRouter.post('/reset-password', body(schemas.resetPassword), wrap(user.resetPassword))

authRouter.get('/me', authenticationAllowTemporary, wrap(user.me))
authRouter.post('/change-password', authenticationAllowTemporary, body(schemas.changePassword), wrap(user.changePassword))
authRouter.post('/signout', authenticationAllowTemporary, wrap(user.signout))
authRouter.post('/update', authentication, body(schemas.updateProfile), wrap(user.update))
authRouter.post('/foto', authentication, uploadImage('foto'), wrap(user.uploadPhoto))
authRouter.delete('/foto', authentication, wrap(user.removePhoto))
authRouter.post('/eliminacao', authentication, wrap(user.requestDeletion))

export default authRouter
