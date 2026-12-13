import DHT from 'hyperdht'
import { BOOTSTRAP_MS, CLOSE_MS, ignore, within } from './lifecycle.mjs'

export function bootstrapAddresses(value) {
  const addresses = Array.isArray(value) ? value : [value]
  if (addresses.length < 1 || addresses.length > 16) throw new Error('Provide 1 to 16 private DHT bootstrap addresses')
  return Array.from(addresses, (entry) => {
    const addr = typeof entry === 'string' && /^([a-z0-9][a-z0-9.-]*):(\d{1,5})$/i.exec(entry.trim())
    if (!addr || Number(addr[2]) < 1 || Number(addr[2]) > 65535) {
      throw new Error('Set a private DHT bootstrap address (host:port)')
    }
    return `${addr[1]}:${Number(addr[2])}`
  })
}

export function closeDht(node) {
  return within(node.destroy({ force: true }), CLOSE_MS, 'DHT shutdown')
}

export function isPublicBootstrap(value) {
  return value === undefined || value === null || value === '' || value === 'public'
}

// Public mode (undefined/null/''/'public') joins the default HyperDHT commons.
// Explicit addresses keep the exact private-bootstrap behaviour.
export async function joinDht(bootstrap, { keyPair } = {}) {
  const node = isPublicBootstrap(bootstrap)
    ? new DHT({ ...(keyPair ? { keyPair } : {}), ephemeral: !keyPair })
    : new DHT({ bootstrap: bootstrapAddresses(bootstrap), ...(keyPair ? { keyPair } : {}), ephemeral: true, firewalled: false })
  try {
    await within(node.ready(), BOOTSTRAP_MS, 'DHT bootstrap')
    return node
  } catch (err) {
    await closeDht(node).catch(ignore)
    throw err
  }
}
