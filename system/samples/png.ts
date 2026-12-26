import { crc32, deflateSync } from 'node:zlib'

// Minimal RGB PNG for fixtures. `solid` gives a blank picture, otherwise a colourful gradient.
export function testPng(width:number, height:number, {seed=0, solid=false}={}) {
  const row = width*3+1, raw = Buffer.alloc(row*height)
  for (let y=0; y<height; y++) {
    for (let x=0; x<width; x++) {
      const i = y*row+1+x*3
      raw[i] = solid ? 40 : Math.floor(x*255/width)+seed & 255
      raw[i+1] = solid ? 40 : Math.floor(y*255/height)
      raw[i+2] = solid ? 40 : (x+y)*3+seed*7 & 255
    }
  }
  const chunk = (type:string, data:Buffer) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length)
    head.write(type,4,'latin1')
    const tail = Buffer.alloc(4)
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4),data])))
    return Buffer.concat([head,data,tail])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height,4)
  header.set([8,2,0,0,0],8)
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))])
}
