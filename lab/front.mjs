// A TCP forwarder so the DHT driver needs no interface on the publishable bridge.
// This also forwards the viewer's WebSocket upgrade without interpreting HTTP.
import net from 'node:net'

const [privateHost, portText] = process.argv.slice(2)
const port = Number(portText)
net.createServer(client => {
  const upstream = net.connect(port, privateHost)
  // Closing one also tears down the other, including failed connections.
  client.on('close', () => upstream.destroy())
  upstream.on('close', () => client.destroy())
  client.on('error', () => client.destroy())
  upstream.on('error', () => upstream.destroy())
  client.pipe(upstream).pipe(client)
}).listen(port, '0.0.0.0')
