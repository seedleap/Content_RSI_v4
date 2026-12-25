import { createHash } from 'node:crypto'

// The response handler scopes this transform to 0039 v1, js/shaders.js.
const original = '8b7a731fd541950f4615c5da27a8cfe8446273e736f165c9ad6edf6f37cded39'
const compatible = 'a65556fc21d865a52de26a63ac7eb8937d02ac7d5458962188ba587ddbdc0599'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

// Move the four shadow samples to the fragment stage, deriving the patch from
// the checked input so the preview tool does not bundle the game's source.
export function compatibleShader(source) {
  if (source.length !== 30505 || sha256(source) !== original) return source
  const lines = source.toString('utf8').split('\n')
  const projection = lines[102].replace('P+uSun.xyz*r', 'vPos.xyz+uSun.xyz*vShade.x')
    .replace('r*.25', 'vShade.x*.25').replace('float sh=', 'float localShadow=')
  const samples = lines[103].replace(' sh = ', ' localShadow = ')
    .replaceAll('textureLod(', 'texture(').replaceAll('S.z),0.)', 'S.z))')
  const shading = lines[111].replace('sh=vShade.x;', 'sh=mix(1.,localShadow,uSun.w);')
  lines.splice(111, 1, projection, samples, shading)
  lines.splice(102, 3, lines[104].replace('mix(1.,sh,uSun.w)', 'r'))
  lines[88] = ''
  const output = Buffer.from(lines.join('\n'), 'utf8')
  return sha256(output) === compatible ? output : source
}
