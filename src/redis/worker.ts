import { Worker } from 'bullmq'
import connection, { PUSH_QUEUE, PushJob, REDIS_PREFIX } from './connection'
import { sendToOne } from './firebase/send-message'

/** Worker dos pushes: lê a fila no Redis e envia pelo Firebase (FCM). */
const workerPush = new Worker<PushJob>(
  PUSH_QUEUE,
  async (job) => {
    await sendToOne(job.data.token, job.data.title, job.data.body, job.data.data)
  },
  {
    connection,
    prefix: REDIS_PREFIX,
    concurrency: 5,
    lockDuration: 60_000,
    removeOnComplete: { count: 1000 },
    removeOnFail: { count: 5000 },
  }
)

workerPush.on('error', (error) => console.error('[push] Erro no worker (Redis):', error?.message ?? error))
workerPush.on('failed', (job, err) => console.error(`[push] Push não enviado (job ${job?.id}): ${err?.message ?? err}`))

export default workerPush
