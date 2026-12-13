import DHT from 'hyperdht'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeDht } from './dht.mjs'
import { BOOTSTRAP_MS, ignore, within } from './lifecycle.mjs'

function interfaceAddress() {
  // Never fall back to loopback: a router advertising 127.0.0.1 is unreachable from other machines.
  return Object.values(networkInterfaces()).flat().find((addr) =>
    addr?.family === 'IPv4' && !addr.internal)?.address
}

export async function startBootstrap({ port = 49737, host } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DHT_PORT must be 1..65535')
  if (host !== undefined && (!isIPv4(host) || host === '0.0.0.0')) {
    throw new Error('DHT_HOST must be a specific local IPv4 address')
  }
  // Without a host, listen on all interfaces (including loopback), advertising
  // the first non-loopback IPv4. Docker can specify its static IPv4 explicitly.
  const advertised = host ?? interfaceAddress()
  if (!advertised) throw new Error('No non-loopback IPv4 found; set DHT_HOST to a LAN-reachable IPv4 address')
  const node = DHT.bootstrapper(port, advertised, { host: host ?? '0.0.0.0', bootstrap: [] })
  let closing
  function close() { return closing ??= closeDht(node) }
  try {
    await within(node.ready(), BOOTSTRAP_MS, 'Private DHT router startup')
    return { address: `${advertised}:${port}`, close }
  } catch (err) {
    await close().catch(ignore)
    throw err
  }
}

async function runBootstrap() {
  const { DHT_PORT, DHT_HOST: host } = process.env
  const port = DHT_PORT === undefined ? 49737 : /^\d{1,5}$/.test(DHT_PORT) ? Number(DHT_PORT) : NaN
  const stopping = Promise.withResolvers()
  process.once('SIGINT', stopping.resolve)
  process.once('SIGTERM', stopping.resolve)
  const router = await startBootstrap({ port, host })
  console.log(`Private DHT listening on ${router.address}`)
  await stopping.promise
  await router.close()
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runBootstrap().catch((err) => {
    console.error(`bootstrap: ${err.message}`)
    process.exitCode = 1
  })
}