import { CountryCode, parsePhoneNumberFromString } from 'libphonenumber-js'

/**
 * Telefones guardados e trocados sempre em formato internacional E.164 (+258841234567).
 * Um número sem indicativo (ex.: 841234567) é lido como sendo do país indicado.
 */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export const isEmail = (value: string): boolean => EMAIL.test(value.trim())

/** Número em E.164, ou null se não for um telefone válido. */
export const normalizePhone = (
  input: string | null | undefined,
  country: string = 'MZ'
): string | null => {
  if (!input) return null
  const phone = parsePhoneNumberFromString(
    String(input).trim(),
    country as CountryCode
  )
  return phone?.isValid() ? phone.number : null
}

/** Email em minúsculas ou telefone em E.164; null se não for nenhum dos dois. */
export const normalizeEmailOrPhone = (
  input: string | null | undefined,
  country?: string
): string | null => {
  if (!input) return null
  const value = String(input).trim()
  return isEmail(value) ? value.toLowerCase() : normalizePhone(value, country)
}

export const isValidPhone = (value?: string | null, country?: string) =>
  !!normalizePhone(value, country)

export const isValidEmailOrPhone = (value?: string | null, country?: string) =>
  !!normalizeEmailOrPhone(value, country)

/** '+258841234567' -> '258841234567' (formato do WhatsApp e do M-Pesa) */
export const toMsisdn = (e164: string): string => e164.replace(/^\+/, '')
