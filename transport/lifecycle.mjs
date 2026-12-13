export const BOOTSTRAP_MS = 12000
export const CONNECT_MS = 12000
export const START_ENGINE_MS = 8000
export const REPLY_MS = 15000
export const CLOSE_MS = 2000

export async function within(promise, ms, description) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${description} timed out after ${ms} ms`)), ms)
    })])
  } finally {
    clearTimeout(timer)
  }
}

// HyperDHT uses streamx, whose write() does not take a Node-style callback.
// A false return is backpressure on both implementations; if the transport
// dies before drain, wake up the caller instead of retaining a stalled queue.
export async function send(stream, bytes) {
  if (stream.destroyed || stream.destroying || stream.writableEnded || stream.writable === false) {
    throw new Error('Write to closed stream')
  }
  if (stream.write(bytes)) return
  await new Promise((resolve, reject) => {
    function cleanup() {
      stream.off('drain', drained)
      stream.off('error', failed)
      stream.off('close', closed)
    }
    function drained() { cleanup(); resolve() }
    function failed(err) { cleanup(); reject(err) }
    function closed() { failed(new Error('Stream closed before drain')) }
    stream.once('drain', drained)
    stream.once('error', failed)
    stream.once('close', closed)
    if (stream.destroyed || stream.destroying) closed()
  })
}

export const ignore = () => {}
