import { networkInterfaces } from 'node:os'
import { execFileSync } from 'node:child_process'
import { isIPv4 } from 'node:net'

function privateV4(address) {
  return isIPv4(address) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address)
}

// macOS may give a Wi-Fi interface several aliases. Share its primary address only.
export function lanInterface() {
  const interfaces = networkInterfaces()
  let first
  if (process.platform === 'darwin') {
    try {
      const route = execFileSync('/sbin/route', ['-n', 'get', 'default'], { encoding: 'utf8', timeout: 1600 })
      first = route.match(/interface:\s*(en\d+)/)?.[1]
    } catch {}
  }
  const names = Object.keys(interfaces).filter((name) => /^(en|eth|wl)/.test(name))
  for (const name of new Set([first, ...names])) {
    if (!name) continue
    const addresses = interfaces[name].filter((item) => !item.internal && privateV4(item.address))
    if (!addresses.length) continue
    let primary
    if (process.platform === 'darwin') {
      try {
        primary = execFileSync('/usr/sbin/ipconfig', ['getifaddr', name], {
          encoding: 'utf8',
          timeout: 1500,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim()
      } catch {}
    }
    const { address, netmask } = addresses.find((item) => item.address === primary) || addresses[0]
    return { address, netmask }
  }
  return null
}

export function sameLan(remote, lan) {
  if (!lan || !privateV4(lan.address) || !privateV4(remote) || !isIPv4(lan.netmask)) return false
  const own = lan.address.split('.'),
    peer = remote.split('.')
  return lan.netmask.split('.').every((mask, i) => (own[i] & mask) === (peer[i] & mask))
}

export function listen(server, port = 0, lan = null) {
  const address = lan?.address || '127.0.0.1'
  if (lan && !sameLan(address, lan)) throw Error('无效的局域网地址')
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, address, () => {
      server.off('error', reject)
      resolve('http://' + address + ':' + server.address().port)
    })
  })
}
