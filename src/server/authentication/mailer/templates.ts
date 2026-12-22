import { ENV_VARS } from '../../../env'
import { escapeHtml } from '../../utils/escape-html'
import { sendEmail } from './mailer'

/** Código de confirmação (registo ou recuperação) para quem se regista só com email. */
const sendConfirmationCode = ({
  title,
  username,
  code,
  mailTo,
}: {
  title: string
  username: string
  code: string
  mailTo: string
}) =>
  sendEmail({
    mailTo,
    subject: `${title} — ${ENV_VARS.appName}`,
    body: `<!doctype html><html lang="pt"><body style="font-family:Arial,sans-serif;background:#f5f6fa;padding:24px">
  <div style="max-width:480px;margin:auto;background:#fff;border-radius:12px;padding:32px">
    <p style="margin:0 0 20px;padding-bottom:16px;border-bottom:3px solid #1f2352;color:#1f2352;font-weight:bold">${escapeHtml(ENV_VARS.churchName)} (${escapeHtml(ENV_VARS.appName)})</p>
    <h2 style="margin-top:0">${escapeHtml(title)}</h2>
    <p>Olá, ${escapeHtml(username)}.</p>
    <p>O seu código de confirmação é:</p>
    <p style="font-size:32px;font-weight:bold;letter-spacing:8px;color:#1f2352;margin:16px 0">${escapeHtml(code)}</p>
    <p style="color:#57534e">O código vale 15 minutos. Se não pediu este código, ignore este email.</p>
  </div>
</body></html>`,
  })

const EmailTemplates = { sendConfirmationCode }

export default EmailTemplates
