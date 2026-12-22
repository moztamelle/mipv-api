import axios from 'axios'
import { toMsisdn } from '../../utils/phone'

/**
 * Envio dos códigos de confirmação pela WhatsApp Cloud API (Meta), com um modelo de mensagem de
 * autenticação aprovado (WHATSAPP_TEMPLATE). WHATSAPP_URL é o número principal e WHATSAPP_URL2 o
 * fallback, usado só quando a Meta recusa o envio pelo primeiro. Cada URL usa o seu token
 * (WHATSAPP_TOKEN2) ou, sem ele, o WHATSAPP_TOKEN.
 * Adaptado do meuevento-api (src/server/authentication/whatsapp/templates.ts).
 */
function senders() {
  return [
    { url: process.env.WHATSAPP_URL, token: process.env.WHATSAPP_TOKEN },
    {
      url: process.env.WHATSAPP_URL2,
      token: process.env.WHATSAPP_TOKEN2 || process.env.WHATSAPP_TOKEN,
    },
  ].filter((sender) => !!sender.url)
}

async function sendVerificationCode(receiver: string, code: string): Promise<'SUCCESS' | 'ERROR'> {
  const data = {
    messaging_product: 'whatsapp',
    to: toMsisdn(receiver),
    type: 'template',
    template: {
      name: process.env.WHATSAPP_TEMPLATE,
      language: { code: process.env.WHATSAPP_TEMPLATE_LANG || 'pt_PT' },
      components: [
        { type: 'body', parameters: [{ type: 'text', text: code }] },
        // Botão "copiar código" dos modelos de autenticação
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] },
      ],
    },
  }

  for (const { url, token } of senders()) {
    try {
      await axios({
        url,
        method: 'post',
        timeout: 15_000,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data,
      })
      return 'SUCCESS'
    } catch (error) {
      console.error(
        `WhatsApp: falhou o envio por ${url}`,
        (error as any).response?.data || (error as any).message
      )
    }
  }
  return 'ERROR'
}

const Whatsapp = { sendVerificationCode }

export default Whatsapp
