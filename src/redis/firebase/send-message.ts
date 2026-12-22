import admin from './configs'
import { deleteFcmToken } from '../db'

/** Só apaga tokens que o Firebase diz estarem mortos (app desinstalada, token inválido). */
const isDeadToken = (error: any): boolean => {
  const code = error?.errorInfo?.code || error?.code
  return (
    code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token'
  )
}

export const sendToOne = async (token: string, title: string, body: string, data?: Record<string, string>) => {
  try {
    await admin.messaging().send({
      token,
      notification: { title, body },
      ...(data ? { data } : {}),
      android: { priority: 'high' },
    })
  } catch (error) {
    if (isDeadToken(error)) {
      await deleteFcmToken(token)
      return
    }
    throw error
  }
}
