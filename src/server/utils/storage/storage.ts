import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import sharp, { type ResizeOptions } from 'sharp'

/** Fotos e cartazes ficam em disco, na pasta storage do projecto (fora do git). */
export const uploadDir = path.join(__dirname, '../../../../storage')

export const ensureStorage = () => {
  if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true })
}

const SAFE_NAME = /^[A-Za-z0-9_.-]+$/

/** Caminho de um ficheiro guardado, ou null se o nome não for seguro ou não existir. */
export const filePath = (fileName: string): string | null => {
  if (!SAFE_NAME.test(fileName) || fileName.includes('..')) return null
  const full = path.join(uploadDir, fileName)
  return fs.existsSync(full) ? full : null
}

/** Proporção dos cartazes e capas. */
export const CARTAZ = 16 / 9

const targetSize = async (buffer: Buffer, maxSize: number, ratio?: number): Promise<ResizeOptions> => {
  if (!ratio) return { width: maxSize, height: maxSize, fit: 'inside', withoutEnlargement: true }
  const meta = await sharp(buffer).metadata()
  // Fotos de telemóvel deitadas: a rotação só vem indicada no ficheiro
  const turned = (meta.orientation ?? 1) >= 5
  const w = (turned ? meta.height : meta.width) ?? maxSize
  const h = (turned ? meta.width : meta.height) ?? maxSize
  const width = Math.max(1, Math.round(Math.min(maxSize, w, h * ratio)))
  return { width, height: Math.max(1, Math.round(width / ratio)), fit: 'cover' }
}

/**
 * Redimensiona e comprime uma imagem (poupa dados móveis) e grava-a em JPEG.
 * maxSize: lado maior em píxeis. ratio: corta ao centro para esta proporção (o site já a envia cortada).
 * Devolve o nome do ficheiro.
 */
export const saveImage = async (buffer: Buffer, prefix: string, maxSize = 640, ratio?: number): Promise<string> => {
  ensureStorage()
  const name = `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.jpg`
  await sharp(buffer)
    .rotate()
    .resize(await targetSize(buffer, maxSize, ratio))
    // O JPEG não tem transparência: sem isto, o fundo de um PNG transparente ficava preto
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 78, mozjpeg: true })
    .toFile(path.join(uploadDir, name))
  return name
}

export const deleteFile = async (fileName: string | null | undefined) => {
  if (!fileName) return
  const full = filePath(fileName)
  if (full) await fs.promises.unlink(full).catch(() => undefined)
}
