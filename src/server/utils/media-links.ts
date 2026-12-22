/**
 * Links da multimédia: leitor incorporado e miniatura. O link não é validado ao gravar (decisão da igreja,
 * até haver regras definidas); openableUrl só decide se dá para o abrir.
 * O conteúdo nunca é carregado para a plataforma: só se guarda o link onde está alojado.
 */

export const isValidUrl = (value: unknown): boolean => {
  try {
    const url = new URL(String(value))
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

/**
 * Endereço que se pode abrir, ou null. Aceita links sem 'https://' ('www.exemplo.com/x'). Nunca devolve
 * 'javascript:' e semelhantes: o link é texto livre e vai parar a um href.
 */
export const openableUrl = (link: string): string | null => {
  const text = String(link ?? '').trim()
  if (isValidUrl(text)) return text
  const withScheme = `https://${text}`
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) || !isValidUrl(withScheme)) return null
  return new URL(withScheme).hostname.includes('.') ? withScheme : null
}

export const youtubeId = (link: string): string | null => {
  try {
    const url = new URL(link)
    const host = url.hostname.replace(/^www\.|^m\./, '')
    if (host === 'youtu.be') return url.pathname.slice(1).split('/')[0] || null
    if (host === 'youtube.com' || host === 'music.youtube.com') {
      if (url.searchParams.get('v')) return url.searchParams.get('v')
      const match = url.pathname.match(/^\/(embed|shorts|live)\/([^/?]+)/)
      return match ? match[2] : null
    }
  } catch {
    return null
  }
  return null
}

export type Provider = 'YOUTUBE' | 'FACEBOOK' | 'SOUNDCLOUD' | 'SPOTIFY' | 'GOOGLE_DRIVE' | 'OUTRO'

export const providerOf = (link: string): Provider => {
  try {
    const host = new URL(link).hostname.replace(/^www\.|^m\./, '')
    if (youtubeId(link)) return 'YOUTUBE'
    if (host === 'facebook.com' || host === 'fb.watch') return 'FACEBOOK'
    if (host === 'soundcloud.com') return 'SOUNDCLOUD'
    if (host === 'open.spotify.com') return 'SPOTIFY'
    if (host === 'drive.google.com') return 'GOOGLE_DRIVE'
  } catch {
    // link inválido: tratado como externo
  }
  return 'OUTRO'
}

/** URL para o leitor incorporado (iframe), ou null quando só se pode abrir o link externo. */
export const embedUrl = (link: string): string | null => {
  const provider = providerOf(link)
  const encoded = encodeURIComponent(link)
  switch (provider) {
    case 'YOUTUBE':
      return `https://www.youtube.com/embed/${youtubeId(link)}`
    case 'FACEBOOK':
      return `https://www.facebook.com/plugins/video.php?href=${encoded}&show_text=false`
    case 'SOUNDCLOUD':
      return `https://w.soundcloud.com/player/?url=${encoded}&visual=false`
    case 'SPOTIFY': {
      const url = new URL(link)
      return `https://open.spotify.com/embed${url.pathname.replace(/^\/intl-[a-z]+/, '')}`
    }
    case 'GOOGLE_DRIVE': {
      const id = driveId(link)
      return id ? `https://drive.google.com/file/d/${id}/preview` : null
    }
    default:
      return null
  }
}

/** Identificador de um ficheiro do Google Drive ('/file/d/ID/view', 'open?id=ID', 'uc?id=ID'), ou null. */
export const driveId = (link: string): string | null => {
  if (providerOf(link) !== 'GOOGLE_DRIVE') return null
  const url = new URL(link)
  const id = url.pathname.match(/\/file\/(?:u\/\d+\/)?d\/([^/]+)/)?.[1] ?? (/^\/(open|uc)$/.test(url.pathname) ? url.searchParams.get('id') : null)
  return id && /^[\w-]+$/.test(id) ? id : null
}

/**
 * Endereço do próprio som, para o leitor da app (permite avançar para qualquer minuto), ou null.
 * No Google Drive, confirm=t salta o aviso dos ficheiros grandes; o ficheiro tem de estar partilhado com
 * "Qualquer pessoa com o link".
 */
export const audioUrl = (link: string): string | null => {
  const id = driveId(link)
  if (id) {
    const key = new URL(link).searchParams.get('resourcekey')
    return `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t${key ? `&resourcekey=${encodeURIComponent(key)}` : ''}`
  }
  return isValidUrl(link) && /\.(mp3|m4a|aac|ogg|opus|wav|flac)$/i.test(new URL(link).pathname) ? link : null
}

/** Miniatura obtida automaticamente do YouTube, quando possível. */
export const autoThumbnail = (link: string): string | null => {
  const id = youtubeId(openableUrl(link) ?? '')
  return id ? `https://img.youtube.com/vi/${id}/hqdefault.jpg` : null
}

/** Acrescenta url (link que se pode abrir, ou null), provider, embed_url e, nos áudios, audio_url. */
export const withPlayer = <T extends { link: string; tipo?: string }>(row: T) => {
  const url = openableUrl(row.link)
  return { ...row, url, provider: providerOf(url ?? ''), embed_url: url ? embedUrl(url) : null, audio_url: url && row.tipo === 'AUDIO' ? audioUrl(url) : null }
}
