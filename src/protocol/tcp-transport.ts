import { Socket } from 'net'
import { MAX_MESSAGE_BYTES, ReconnectingTransport } from './reconnecting-transport.js'
import { MCPMessage } from './types.js'
import { logger } from '../utils/logger.js'

const NEWLINE = 0x0a

/**
 * TCP transport implementation for network MCP communication
 * Compatible with C++ duckdb_mcp TCP mode
 */
export class TCPTransport extends ReconnectingTransport {
  private host: string
  private port: number
  private socket?: Socket
  // Bytes of the message being received. Decoded only once complete, because a
  // character can be split between two packets.
  private partial: Buffer[] = []
  private partialBytes = 0
  private keepAliveInterval?: ReturnType<typeof setInterval>

  constructor(host: string, port: number) {
    super()
    this.host = host
    this.port = port
  }

  protected open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new Socket()
      this.socket = socket
      this.partial = []
      this.partialBytes = 0
      // A socket that was replaced or closed on purpose no longer drives the state.
      const isCurrent = () => this.socket === socket

      // Set socket options
      socket.setKeepAlive(true, 60000) // Keep-alive every 60 seconds
      socket.setNoDelay(true) // Disable Nagle algorithm for lower latency

      const connectTimeout = setTimeout(() => {
        reject(new Error(`Connection timeout to ${this.host}:${this.port}`))
        socket.destroy()
      }, this.connectTimeout)

      socket.connect(this.port, this.host, () => {
        clearTimeout(connectTimeout)
        if (!isCurrent()) return
        this.startKeepAlive()
        this.handleOpen().then(resolve, reject)
      })

      // Handle incoming data
      socket.on('data', (chunk: Buffer) => {
        if (isCurrent()) this.processChunk(chunk)
      })

      // Handle errors
      socket.on('error', (error: Error) => {
        clearTimeout(connectTimeout)
        reject(new Error(`Failed to connect: ${error.message}`))
        if (isCurrent()) this.reportError(error)
      })

      // Handle connection close
      socket.on('close', () => {
        clearTimeout(connectTimeout)
        reject(new Error('Failed to connect: connection closed'))
        if (!isCurrent()) return
        this.stopKeepAlive()
        this.handleClose()
      })
    })
  }

  protected closeConnection(): void {
    this.stopKeepAlive()
    const socket = this.socket
    this.socket = undefined
    socket?.destroy()
  }

  async send(message: MCPMessage): Promise<void> {
    if (!this.connected || !this.socket) {
      throw new Error('Transport not connected')
    }

    if (this.socket.destroyed || !this.socket.writable) {
      throw new Error('TCP socket is not writable')
    }

    return new Promise((resolve, reject) => {
      const serialized = this.formatter.serialize(message)
      const data = `${serialized}\n` // Add newline delimiter

      this.socket?.write(data, 'utf-8', (error) => {
        if (error) {
          reject(new Error(`Failed to send message: ${error.message}`))
        } else {
          resolve()
        }
      })
    })
  }

  isConnected(): boolean {
    return this.connected && !this.socket?.destroyed && this.socket?.writable === true
  }

  /**
   * Extract the complete newline-delimited messages, keep the rest for later
   */
  private processChunk(chunk: Buffer): void {
    let start = 0
    for (;;) {
      const newline = chunk.indexOf(NEWLINE, start)
      const part = chunk.subarray(start, newline === -1 ? undefined : newline)
      this.partial.push(part)
      this.partialBytes += part.length

      if (this.partialBytes > MAX_MESSAGE_BYTES) {
        this.partial = []
        this.fail(new Error(`Message larger than ${MAX_MESSAGE_BYTES} bytes`))
        return
      }
      if (newline === -1) return

      const line = Buffer.concat(this.partial).toString('utf-8')
      this.partial = []
      this.partialBytes = 0
      start = newline + 1
      if (line.trim()) this.handleMessage(line)
    }
  }

  /**
   * Start keep-alive mechanism
   */
  private startKeepAlive(intervalMs: number = 30000): void {
    if (this.keepAliveInterval) {
      return
    }

    this.keepAliveInterval = setInterval(() => {
      this.sendPing().catch((error) => {
        logger.error('Keep-alive ping failed:', error)
      })
    }, intervalMs)
  }

  /**
   * Stop keep-alive mechanism
   */
  private stopKeepAlive(): void {
    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval)
      this.keepAliveInterval = undefined
    }
  }

  /**
   * Send a ping message to check connection health
   */
  private async sendPing(): Promise<void> {
    if (!this.connected) {
      return
    }

    await this.send({
      jsonrpc: '2.0',
      method: 'ping',
      params: { timestamp: Date.now() },
      id: `ping-${Date.now()}`,
    })
  }

  /**
   * Get socket state (for debugging)
   */
  getSocketState(): string {
    if (!this.socket) return 'NOT_CREATED'
    if (this.socket.destroyed) return 'DESTROYED'
    if (!this.socket.writable) return 'NOT_WRITABLE'
    if (!this.socket.readable) return 'NOT_READABLE'
    if (this.connected) return 'CONNECTED'
    return 'CONNECTING'
  }
}
