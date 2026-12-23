import WebSocket from 'ws'
import { MAX_MESSAGE_BYTES, ReconnectingTransport } from './reconnecting-transport.js'
import { MCPMessage } from './types.js'
import { logger } from '../utils/logger.js'

/**
 * WebSocket transport implementation for real-time MCP communication
 * Compatible with Python mcp-server-motherduck WebSocket mode
 */
export class WebSocketTransport extends ReconnectingTransport {
  private url: string
  private ws?: WebSocket
  private pingInterval?: ReturnType<typeof setInterval>
  private headers: Record<string, string>

  constructor(url: string, headers: Record<string, string> = {}) {
    super()
    this.url = url
    this.headers = headers
  }

  protected open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, {
        headers: this.headers,
        perMessageDeflate: false, // Disable compression for better latency
        handshakeTimeout: this.connectTimeout,
        maxPayload: MAX_MESSAGE_BYTES,
      })
      this.ws = ws
      // A socket that was replaced or closed on purpose no longer drives the state.
      const isCurrent = () => this.ws === ws

      ws.on('open', () => {
        if (!isCurrent()) return
        this.startPingInterval()
        this.handleOpen().then(resolve, reject)
      })

      ws.on('message', (data: WebSocket.Data) => {
        if (isCurrent()) this.handleMessage(data.toString())
      })

      ws.on('error', (error: Error & { code?: string }) => {
        reject(new Error(`Failed to connect: ${error.message}`))
        if (!isCurrent()) return
        if (error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
          this.fail(error)
        } else {
          this.reportError(error)
        }
      })

      ws.on('close', () => {
        reject(new Error('Failed to connect: connection closed'))
        if (!isCurrent()) return
        this.stopPingInterval()
        this.handleClose()
      })
    })
  }

  protected closeConnection(): void {
    this.stopPingInterval()
    const ws = this.ws
    this.ws = undefined
    ws?.close(1000, 'Client disconnect')
  }

  async send(message: MCPMessage): Promise<void> {
    if (!this.connected || !this.ws) {
      throw new Error('Transport not connected')
    }

    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not open')
    }

    return new Promise((resolve, reject) => {
      const serialized = this.formatter.serialize(message)

      this.ws?.send(serialized, (error) => {
        if (error) {
          reject(new Error(`Failed to send message: ${error.message}`))
        } else {
          resolve()
        }
      })
    })
  }

  isConnected(): boolean {
    return this.connected && this.ws?.readyState === WebSocket.OPEN
  }

  /**
   * Start sending periodic ping messages to keep connection alive
   */
  private startPingInterval(intervalMs: number = 30000): void {
    if (this.pingInterval) {
      return
    }

    this.pingInterval = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.ping((error?: Error) => {
          if (error) {
            logger.error('Ping failed:', error)
          }
        })
      }
    }, intervalMs)
  }

  /**
   * Stop the ping interval
   */
  private stopPingInterval(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval)
      this.pingInterval = undefined
    }
  }

  /**
   * Get WebSocket ready state (for debugging)
   */
  getReadyState(): string {
    if (!this.ws) return 'NOT_CREATED'

    switch (this.ws.readyState) {
      case WebSocket.CONNECTING:
        return 'CONNECTING'
      case WebSocket.OPEN:
        return 'OPEN'
      case WebSocket.CLOSING:
        return 'CLOSING'
      case WebSocket.CLOSED:
        return 'CLOSED'
      default:
        return 'UNKNOWN'
    }
  }
}
