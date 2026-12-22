import nodemailer from 'nodemailer'
import { ENV_VARS } from '../../../env'

/** Envio de emails pela conta EMAIL_USER (Gmail com palavra-passe de aplicação). */
const transporter = nodemailer.createTransport({
  service: 'Gmail',
  auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASSWORD },
})

export const sendEmail = async ({
  mailTo,
  subject,
  body,
}: {
  mailTo: string
  subject: string
  body: string
}): Promise<'SUCCESS' | 'ERROR'> => {
  try {
    const response: any = await transporter.sendMail({
      from: `${ENV_VARS.appName}<${process.env.EMAIL_USER}>`,
      to: mailTo,
      subject,
      html: body,
    })
    return response?.response?.startsWith('250') ? 'SUCCESS' : 'ERROR'
  } catch (error) {
    console.error('[email] Não foi possível enviar:', (error as Error)?.message ?? error)
    return 'ERROR'
  }
}
