/**
 * Read the host's locale preference when the settings service exposes it.
 * Anything missing, malformed, or throwing falls back to Chinese, the plugin's
 * primary language. Kept free of `@deepseek-ai` imports.
 */

function attempt(read) {
  try {
    return read()
  } catch {
    return undefined
  }
}

function fromSection(section) {
  if (section === null || typeof section !== 'object') return undefined
  const preference = section.preference
  if (typeof preference !== 'string') return undefined
  return preference.toLowerCase().startsWith('en') ? 'en' : 'zh'
}

function readSection(settings) {
  if (typeof settings.get !== 'function') return undefined
  return settings.get('locale')
}

function readDescriptors(settings) {
  if (typeof settings.describe !== 'function') return undefined
  const descriptors = settings.describe()
  if (!Array.isArray(descriptors)) return undefined
  const match = descriptors.find(row => row !== null && typeof row === 'object' && row.ns === 'locale')
  return match?.value
}

export function readLanguage(ctx) {
  let settings
  try {
    settings = ctx.get?.('settings')
  } catch {
    return 'zh'
  }
  if (settings === undefined || settings === null) return 'zh'
  return attempt(() => fromSection(readDescriptors(settings)))
    ?? attempt(() => fromSection(readSection(settings)))
    ?? 'zh'
}
