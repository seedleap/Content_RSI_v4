// Shared by the file picker, clipboard, upload validation and read-only routes.
const formats = {
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  m4v: 'video/x-m4v', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  gif: 'image/gif', avif: 'image/avif',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg',
  flac: 'audio/flac', aac: 'audio/aac',
}
const extensions = Object.keys(formats)
export const clipName = new RegExp('^[0-9a-f-]{36}\\.(?:' + extensions.join('|') + ')$', 'i')
export const acceptMedia = [...new Set(Object.values(formats)), ...extensions.map(ext => '.' + ext)].join(',')
export const mime = ext => Object.hasOwn(formats, ext) ? formats[ext] : null
export function extension(name) {
  const ext = typeof name === 'string' && /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase()
  return ext && mime(ext) ? ext : null
}

export function mediaFiles(files) {
  return Array.from(files).flatMap((file, i) => {
    if (!file.size) return []
    if (extension(file.name)) return [file]
    const type = file.type.split(';')[0].toLowerCase()
    const ext = extensions.find(key => formats[key] === type)
    if (!ext) return []
    return [new File([file], (file.name || '素材-' + (i + 1)) + '.' + ext, { type })]
  })
}
