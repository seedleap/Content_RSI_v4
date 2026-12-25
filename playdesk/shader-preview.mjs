import { compatibleShader } from './public/preview-kit/compat.mjs'

// A response transform only. Never load this from capture, export or model input paths.
export function shaderTarget(game, pathname) {
  return game?.id === '0039' && game.version === 1 && pathname === '/js/shaders.js'
}
export function previewBytes(game, pathname, bytes) {
  return shaderTarget(game, pathname) ? compatibleShader(bytes) : bytes
}
