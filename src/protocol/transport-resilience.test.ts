import { afterEach, describe, expect, it, vi } from 'vitest'
import http from 'http'
import net from 'net'
import type { AddressInfo } from 'net'
import { WebSocketServer, type WebSocket } from 'ws'
import { MCPClient } from '../client/MCPClient.js'
import { HTTPTransport } from './http-transport.js'
import { TCPTransport } from './tcp-transport.js'
import { WebSocketTransport } from './websocket-transport.js'

// Real servers, no mocks. An `error` event without a listener stops the process, so
// vitest reports it as an unhandled error and the run fails.

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function answer(text: string): string | undefined {
  const { id, method } = JSON.parse(text)
  if (id === undefined) return undefined
  const results: Record<string, unknown> = {
    initialize: {
      protocolVersion: '2025-03-26',
      capabilities: { resources: {}, tools: {} },
      serverInfo: { name: 'test', version: '1' },
    },
    'resources/list': { resources: [{ uri: 'été', name: 'été' }] },
    'tools/list': { tools: [] },
  }
  return JSON.stringify({ jsonrpc: '2.0', id, result: results[method] ?? {} })
}

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => server.close())
  return (server.address() as AddressInfo).port
}

async function startWebSocket(onConnection: (socket: WebSocket) => void = () => {}) {
  const server = http.createServer()
  const sockets: WebSocket[] = []
  new WebSocketServer({ server }).on('connection', (socket) => {
    sockets.push(socket)
    socket.on('message', (data) => {
      const reply = answer(data.toString())
      if (reply) socket.send(reply)
    })
    onConnection(socket)
  })
  const stop = () => {
    server.close()
    sockets.forEach((socket) => socket.terminate())
  }
  const url = `ws://127.0.0.1:${await listen(server)}`
  cleanups.push(stop)
  return { url, sockets, stop }
}

async function startTcp(write = (socket: net.Socket, text: string) => void socket.write(text)) {
  const sockets: net.Socket[] = []
  const server = net.createServer((socket) => {
    sockets.push(socket)
    socket.on('error', () => {})
    let pending = ''
    socket.on('data', (data) => {
      const lines = (pending + data).split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) {
        const reply = answer(line)
        if (reply) write(socket, `${reply}\n`)
      }
    })
  })
  const stop = () => {
    server.close()
    sockets.forEach((socket) => socket.destroy())
  }
  const port = await listen(server)
  cleanups.push(stop)
  return { port, url: `tcp://127.0.0.1:${port}`, sockets, stop }
}

async function attach(url: string, transport: 'websocket' | 'tcp') {
  const client = new MCPClient()
  cleanups.push(() => void client.disconnectAll().catch(() => {}))
  await client.attachServer(url, 'server', transport)
  return client
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe.each(['websocket', 'tcp'] as const)('%s server that misbehaves', (transport) => {
  const start = () => (transport === 'tcp' ? startTcp() : startWebSocket())

  it('rejects when the connection is refused', async () => {
    const { url, stop } = await start()
    stop()
    await pause(20)
    await expect(attach(url, transport)).rejects.toThrow('ECONNREFUSED')
  })

  it('survives an invalid message', async () => {
    const { url, sockets } = await start()
    const client = await attach(url, transport)
    const socket = sockets[0] as net.Socket & WebSocket
    if (transport === 'tcp') socket.write('not json\n')
    else socket.send('not json')

    await pause(50)
    await expect(client.listResources('server')).resolves.toHaveLength(1)
  })

  it('reconnects after a lost connection', async () => {
    const { url, sockets } = await start()
    const client = await attach(url, transport)
    if (transport === 'tcp') (sockets[0] as net.Socket).destroy()
    else (sockets[0] as WebSocket).terminate()

    await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 3000 })
    await pause(50)
    await expect(client.listResources('server')).resolves.toHaveLength(1)
  })

  it('does not reconnect after a detach', async () => {
    const { url, sockets } = await start()
    const client = await attach(url, transport)
    if (transport === 'tcp') (sockets[0] as net.Socket).destroy()
    else (sockets[0] as WebSocket).terminate()
    await pause(50)
    await client.detachServer('server')

    await pause(1300)
    expect(sockets).toHaveLength(1)
  })
})

describe.each(['websocket', 'tcp'] as const)('%s server that stops for good', (kind) => {
  it('ends the session and leaves the event loop free', async () => {
    const { url, stop, ...server } = await (kind === 'tcp' ? startTcp() : startWebSocket())
    const transport =
      kind === 'tcp'
        ? new TCPTransport('127.0.0.1', Number(new URL(url).port))
        : new WebSocketTransport(url)
    cleanups.push(() => void transport.disconnect())
    ;(transport as any).reconnectDelay = 1
    await transport.connect()
    await vi.waitFor(() => expect(server.sockets).toHaveLength(1))
    stop()

    const received = []
    const messages = { [Symbol.asyncIterator]: () => transport.receive() }
    for await (const message of messages) received.push(message)

    expect(received.length).toBeLessThanOrEqual(1)
    expect(transport.isConnected()).toBe(false)
  })
})

describe('WebSocketTransport', () => {
  it('gives up on a server that never completes the handshake', async () => {
    const port = await listen(net.createServer((socket) => cleanups.push(() => socket.destroy())))
    const transport = new WebSocketTransport(`ws://127.0.0.1:${port}`)
    ;(transport as any).connectTimeout = 100

    await expect(transport.connect()).rejects.toThrow('timed out')
  })

  it('settles a connection attempt interrupted by disconnect()', async () => {
    const port = await listen(net.createServer((socket) => cleanups.push(() => socket.destroy())))
    const transport = new WebSocketTransport(`ws://127.0.0.1:${port}`)
    const attempt = transport.connect()
    await transport.disconnect()

    await expect(attempt).rejects.toThrow('Failed to connect')
  })
})

describe('TCPTransport', () => {
  it('decodes a character split between two packets', async () => {
    let sent = Promise.resolve()
    const { url } = await startTcp((socket, text) => {
      const bytes = Buffer.from(text)
      const split = bytes.indexOf(0xc3) + 1 // between the two bytes of 'é'
      sent = sent.then(async () => {
        socket.write(bytes.subarray(0, split))
        await pause(30)
        socket.write(bytes.subarray(split))
      })
    })
    const client = await attach(url, 'tcp')

    expect(await client.listResources('server')).toMatchObject([{ uri: 'été', name: 'été' }])
  })

  it('drops a server that sends an oversized message', () => {
    const transport = new TCPTransport('127.0.0.1', 1) as any
    const errors: Error[] = []
    transport.on('error', (error: Error) => errors.push(error))
    const chunk = Buffer.alloc(1024 * 1024, 'a')
    for (let i = 0; i < 101; i++) transport.processChunk(chunk)

    expect(errors).toMatchObject([{ message: expect.stringContaining('Message larger than') }])
    expect(transport.partial).toEqual([])
  })
})

describe('HTTPTransport', () => {
  it('does not follow redirects', async () => {
    let reached = 0
    const target = http.createServer((_request, response) => {
      reached++
      response.end('{}')
    })
    const targetPort = await listen(target)
    const redirecting = http.createServer((_request, response) => {
      response.writeHead(307, { location: `http://127.0.0.1:${targetPort}/` }).end()
    })
    const transport = new HTTPTransport(`http://127.0.0.1:${await listen(redirecting)}`, {
      'X-Api-Key': 'secret',
    })

    await expect(transport.connect()).rejects.toThrow('307')
    expect(reached).toBe(0)
  })
})
