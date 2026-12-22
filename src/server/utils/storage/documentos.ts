import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { uploadDir } from './storage'

/** Numa pasta à parte: /api/file/:name (público) só serve ficheiros da pasta principal, nunca os documentos. */
const dir = path.join(uploadDir, 'documentos')

export type Formato = 'IMAGEM' | 'PDF' | 'WORD' | 'EXCEL'

const starts = (b: Buffer, ...bytes: number[]) => bytes.every((v, i) => b[i] === v)
const ole = (b: Buffer) => starts(b, 0xd0, 0xcf, 0x11, 0xe0)
/** Os .docx e .xlsx são ZIP; a pasta interna diz qual é. */
const zipCom = (pasta: string) => (b: Buffer) => starts(b, 0x50, 0x4b) && b.includes(pasta)

const OFFICE = 'application/vnd.openxmlformats-officedocument'
const TIPOS: Record<string, { formato: Formato; mime: string; confere: (b: Buffer) => boolean }> = {
  jpg: { formato: 'IMAGEM', mime: 'image/jpeg', confere: (b) => starts(b, 0xff, 0xd8, 0xff) },
  png: { formato: 'IMAGEM', mime: 'image/png', confere: (b) => starts(b, 0x89, 0x50, 0x4e, 0x47) },
  webp: { formato: 'IMAGEM', mime: 'image/webp', confere: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
  pdf: { formato: 'PDF', mime: 'application/pdf', confere: (b) => b.subarray(0, 1024).includes('%PDF-') },
  doc: { formato: 'WORD', mime: 'application/msword', confere: ole },
  docx: { formato: 'WORD', mime: `${OFFICE}.wordprocessingml.document`, confere: zipCom('word/') },
  xls: { formato: 'EXCEL', mime: 'application/vnd.ms-excel', confere: ole },
  xlsx: { formato: 'EXCEL', mime: `${OFFICE}.spreadsheetml.sheet`, confere: zipCom('xl/') },
}

const extensao = (nome: string) => path.extname(nome).slice(1).toLowerCase().replace(/^jpeg$/, 'jpg')
export const mimeDe = (nome: string) => TIPOS[extensao(nome)]?.mime ?? 'application/octet-stream'

/** Formato do ficheiro, pela extensão e pelo conteúdo; null se não for aceite ou se um não bater com o outro. */
export const formatoDe = (nome: string, buffer: Buffer): Formato | null => {
  const tipo = TIPOS[extensao(nome)]
  return tipo?.confere(buffer) ? tipo.formato : null
}

/** Grava o ficheiro como veio e devolve o nome em disco. */
export const guardarDocumento = async (nome: string, buffer: Buffer): Promise<string> => {
  await fs.promises.mkdir(dir, { recursive: true })
  const ficheiro = `doc-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${extensao(nome)}`
  await fs.promises.writeFile(path.join(dir, ficheiro), buffer)
  return ficheiro
}

export const caminhoDocumento = (ficheiro: string): string | null => {
  const full = path.join(dir, path.basename(ficheiro))
  return fs.existsSync(full) ? full : null
}

export const apagarDocumento = async (ficheiro: string) => {
  await fs.promises.unlink(path.join(dir, path.basename(ficheiro))).catch(() => undefined)
}

const VALIDADE_MS = 5 * 60_000
const chave = crypto.createHash('sha256').update(`documentos:${process.env.DATABASE_URL}`).digest()
const assinar = (id: number, exp: number) => crypto.createHmac('sha256', chave).update(`${id}.${exp}`).digest('hex')

/** Ligações temporárias (url: o ficheiro; ver: a página que o mostra): abre-se sem levar a palavra-passe no endereço. */
export const ligacao = (id: number) => {
  const exp = Date.now() + VALIDADE_MS
  const assinatura = `?exp=${exp}&sig=${assinar(id, exp)}`
  return { url: `/api/documentos/${id}/ficheiro${assinatura}`, ver: `/api/documentos/${id}/ver${assinatura}` }
}

export const ligacaoValida = (id: number, exp: number, sig: string) => {
  const certa = Buffer.from(assinar(id, exp))
  const dada = Buffer.from(sig)
  return exp > Date.now() && certa.length === dada.length && crypto.timingSafeEqual(certa, dada)
}
