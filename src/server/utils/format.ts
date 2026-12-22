const pad = (n: number) => String(n).padStart(2, '0')

/** 24/12/2026 (o processo corre em hora de Maputo, ver timezone.ts). */
export const formatDate = (value: Date | string) => {
  const d = new Date(value)
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`
}

/** 18h30 */
export const formatTime = (value: Date | string) => {
  const d = new Date(value)
  return `${pad(d.getHours())}h${pad(d.getMinutes())}`
}

/**
 * Data/hora recebida do cliente → 'AAAA-MM-DD HH:mm:ss' na hora de Maputo, para colunas TIMESTAMP (sem fuso).
 * Aceita '2026-12-24T18:30' (hora local) e ISO com fuso ('…Z'): o Postgres ignoraria o fuso e gravaria a hora errada.
 */
export const toLocalTimestamp = (value: unknown): string | null => {
  if (!value) return null
  const d = new Date(String(value))
  if (isNaN(d.getTime())) return null
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
