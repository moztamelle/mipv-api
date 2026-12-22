import cron from 'node-cron'
import db from '../database/connection'
import { inscritosIds } from '../database/queries/eventos'
import { formatTime } from './format'
import { notifyPessoas } from './notify'

/**
 * Lembretes dos eventos (hora de Maputo):
 *  - véspera, às 12h00: inscritos e interessados;
 *  - no próprio dia, às 07h00: inscritos;
 *  - se o evento começar até às 07h00, o lembrete do dia sai 2 horas antes do início.
 * lembretes_enviados evita repetições (também se a API reiniciar).
 */
const sendReminders = async (tipo: 'VESPERA' | 'DIA', eventos: any[]) => {
  for (const evento of eventos) {
    const claimed = await db.oneOrNone(
      'INSERT INTO lembretes_enviados (evento_id, tipo) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING evento_id',
      [evento.id, tipo]
    )
    if (!claimed) continue
    await notifyPessoas(
      await inscritosIds(evento.id, tipo === 'VESPERA'),
      tipo === 'VESPERA' ? 'LEMBRETE_VESPERA' : 'LEMBRETE_DIA',
      tipo === 'VESPERA' ? `Amanhã: ${evento.titulo}` : `Hoje: ${evento.titulo}`,
      tipo === 'VESPERA'
        ? `Amanhã às ${formatTime(evento.inicio)} em ${evento.local}.`
        : `Hoje às ${formatTime(evento.inicio)} em ${evento.local}.`,
      { evento_id: String(evento.id) }
    )
  }
}

/** Véspera: corre às 12h00. */
export const eveReminders = async () => {
  const vespera = await db.any(
    "SELECT id, titulo, inicio, local FROM eventos WHERE tipo = 'EVENTO' AND estado = 'PUBLICADO' AND inicio::date = current_date + 1"
  )
  await sendReminders('VESPERA', vespera)
}

/** Próprio dia: corre às 07h00. */
export const dayReminders = async () => {
  const hoje = await db.any(
    `SELECT id, titulo, inicio, local FROM eventos
     WHERE tipo = 'EVENTO' AND estado = 'PUBLICADO' AND inicio::date = current_date AND inicio::time > '07:00' AND inicio > now()`
  )
  await sendReminders('DIA', hoje)
}

export const earlyReminders = async () => {
  const cedo = await db.any(
    `SELECT id, titulo, inicio, local FROM eventos
     WHERE tipo = 'EVENTO' AND estado = 'PUBLICADO' AND inicio::time <= '07:00' AND inicio > now() AND inicio <= now() + interval '2 hours'`
  )
  await sendReminders('DIA', cedo)
}

/** Eventos passados ficam "Concluído" e deixam de aceitar inscrições; anúncios terminam depois do dia "mostrar até". */
export const concludeEvents = () =>
  db.result(
    `UPDATE eventos SET estado = 'CONCLUIDO' WHERE estado = 'PUBLICADO'
       AND CASE tipo WHEN 'ANUNCIO' THEN mostrar_ate < current_date ELSE COALESCE(fim, inicio) < now() END`
  )

/** Tokens de aparelhos sem actividade há 180 dias. */
const cleanTokens = () => db.result("DELETE FROM fcm_tokens WHERE last_active < now() - interval '180 days'")

const run = (name: string, task: () => Promise<unknown>) => () =>
  task().catch((error) => console.error(`[agendador] ${name} falhou:`, error))

export default function startSchedulers() {
  const timezone = 'Africa/Maputo'
  cron.schedule('0 12 * * *', run('lembretes da véspera', eveReminders), { timezone })
  cron.schedule('0 7 * * *', run('lembretes do dia', dayReminders), { timezone })
  cron.schedule('*/10 * * * *', run('lembretes antes das 07h00', earlyReminders), { timezone })
  cron.schedule('*/15 * * * *', run('concluir eventos', concludeEvents), { timezone })
  cron.schedule('0 3 * * *', run('limpar tokens', cleanTokens), { timezone })
}
