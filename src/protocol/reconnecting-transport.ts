import { Transport } from './transport.js'
import { MCPMessage } from './types.js'

/** Largest message accepted from a server (the default of the `ws` library). */
export const MAX_MESSAGE_BYTES = 100 * 1024 * 1024

/**
 * Message queue and reconnection shared by the socket transports.
 *
 * A dropped connection is retried with an exponential backoff. The transport ends
 * when `disconnect()` is called, when the retries are used up or after `fail()`:
 * from then on `receive()` completes and nothing reconnects.
 */
export abstract class ReconnectingTransport extends Transport {
  protected connected = false
  /** Longest wait for a connection to open, in milliseconds. */
  protected connectTimeout = 10000
  private ended = true
  private messageQueue: MCPMessage[] = []
  private waiters: Array<() => void> = []
  private reconnectAttempts = 0
  private maxReconnectAttempts = 5
  private reconnectDelay = 1000
  private reconnectTimer?: ReturnType<typeof setTimeout>

  /** Open one connection. Must settle whatever happens to the socket. */
  protected abstract open(): Promise<void>

  /** Drop the current socket, if any. Its later events must not change the state. */
  protected abstract closeConnection(): void

  async connect(): Promise<void> {
    if (this.connected) {
      return
    }

    clearTimeout(this.reconnectTimer)
    this.ended = false
    try {
      await this.open()
    } catch (error) {
      this.end()
      throw error
    }
  }

  async disconnect(): Promise<void> {
    this.end()
  }

  async *receive(): AsyncIterator<MCPMessage> {
    for (;;) {
      const message = this.messageQueue.shift()
      if (message) {
        yield message
      } else if (this.ended) {
        return
      } else {
        await new Promise<void>((resolve) => this.waiters.push(resolve))
      }
    }
  }

  /** To call by `open()` once the socket is usable. */
  protected async handleOpen(): Promise<void> {
    this.connected = true
    await this.send({
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        protocolVersion: '1.0.0',
        capabilities: {
          resources: true,
          tools: true,
        },
      },
      id: 'init',
    })
  }

  /** To call when the current socket is closed. */
  protected handleClose(): void {
    const wasConnected = this.connected
    this.connected = false
    if (wasConnected && !this.ended) {
      this.scheduleReconnect()
    }
  }

  protected handleMessage(text: string): void {
    let message: MCPMessage
    try {
      message = this.formatter.parseMessage(text)
    } catch (error) {
      this.reportError(error)
      return
    }
    // Only a server that answers gets a new set of retries.
    this.reconnectAttempts = 0
    this.messageQueue.push(message)
    this.wakeReceivers()
    this.emit('message', message)
  }

  /** Report an error after which this server must not be contacted again. */
  protected fail(error: Error): void {
    this.end()
    this.reportError(error)
  }

  private end(): void {
    clearTimeout(this.reconnectTimer)
    this.ended = true
    this.connected = false
    this.closeConnection()
    this.wakeReceivers()
  }

  private wakeReceivers(): void {
    for (const wake of this.waiters.splice(0)) wake()
  }

  private scheduleReconnect(): void {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.fail(new Error(`Connection lost after ${this.reconnectAttempts} reconnection attempts`))
      return
    }

    const delay = Math.min(this.reconnectDelay * 2 ** this.reconnectAttempts, 30000)
    this.reconnectAttempts++
    this.reconnectTimer = setTimeout(() => {
      this.open().catch(() => {
        if (this.ended) return
        this.connected = false
        this.closeConnection()
        this.scheduleReconnect()
      })
    }, delay)
  }
}
