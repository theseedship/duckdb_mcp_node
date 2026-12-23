import { Readable, Writable } from 'stream'
import { EventEmitter } from 'events'
import { MCPMessage } from './types.js'
import { MessageFormatter } from './messages.js'
import { logger } from '../utils/logger.js'

/**
 * Abstract transport interface for MCP communication
 * Extends EventEmitter to support event-based messaging
 */
export abstract class Transport extends EventEmitter {
  protected formatter = new MessageFormatter()

  abstract connect(): Promise<void>
  abstract disconnect(): Promise<void>
  abstract send(message: MCPMessage): Promise<void>
  abstract receive(): AsyncIterator<MCPMessage>
  abstract isConnected(): boolean

  constructor() {
    super()
  }

  /**
   * Log an error and emit it as an `error` event. Without a listener, Node.js
   * would throw that event and stop the process, so it is only logged.
   */
  protected reportError(error: unknown): void {
    // The message only: an HTTP error object also holds the request headers.
    logger.error('MCP transport error:', error instanceof Error ? error.message : error)
    if (this.listenerCount('error') > 0) {
      this.emit('error', error)
    }
  }
}

/**
 * Stdio transport implementation for process communication
 */
export class StdioTransport extends Transport {
  private input: Readable
  private output: Writable
  private connected = false
  private buffer = ''
  private messageQueue: MCPMessage[] = []
  private waitingResolvers: Array<(value: IteratorResult<MCPMessage>) => void> = []

  constructor(input?: Readable, output?: Writable) {
    super()
    this.input = input || process.stdin
    this.output = output || process.stdout
  }

  async connect(): Promise<void> {
    if (this.connected) {
      return
    }

    // Set up input stream handling
    this.input.setEncoding('utf-8')

    this.input.on('data', (chunk: string) => {
      this.buffer += chunk
      this.processBuffer()
    })

    this.input.on('end', () => {
      this.connected = false
      this.resolveWaitingIterators(true)
    })

    this.input.on('error', (error) => {
      logger.error('Stdio input error:', error)
      this.connected = false
      this.resolveWaitingIterators(true)
    })

    this.connected = true
  }

  async disconnect(): Promise<void> {
    if (!this.connected) {
      return
    }

    this.connected = false
    this.resolveWaitingIterators(true)

    // Don't close stdin/stdout as they belong to the process
    if (this.input !== process.stdin) {
      this.input.destroy()
    }
  }

  async send(message: MCPMessage): Promise<void> {
    if (!this.connected) {
      throw new Error('Transport not connected')
    }

    const serialized = this.formatter.serialize(message)
    const data = `${serialized}\n`

    return new Promise((resolve, reject) => {
      this.output.write(data, (error) => {
        if (error) {
          reject(error)
        } else {
          resolve()
        }
      })
    })
  }

  async *receive(): AsyncIterator<MCPMessage> {
    while (this.connected || this.messageQueue.length > 0) {
      // If we have messages in queue, yield them
      if (this.messageQueue.length > 0) {
        const message = this.messageQueue.shift()
        if (message) {
          yield message
        }
      } else {
        // Wait for next message
        const result = await this.waitForMessage()
        if (result.done) {
          return
        }
        yield result.value
      }
    }
  }

  isConnected(): boolean {
    return this.connected
  }

  /**
   * Process the input buffer and extract complete messages
   */
  private processBuffer(): void {
    // Split buffer by newlines to find complete messages
    const lines = this.buffer.split('\n')

    // Keep the last incomplete line in the buffer
    this.buffer = lines.pop() || ''

    // Process complete lines
    for (const line of lines) {
      if (line.trim()) {
        try {
          const message = this.formatter.parseMessage(line)
          this.messageQueue.push(message)
          this.resolveWaitingIterators(false)
        } catch (error) {
          logger.error('Failed to parse message:', error)
        }
      }
    }
  }

  /**
   * Wait for the next message
   */
  private waitForMessage(): Promise<IteratorResult<MCPMessage>> {
    return new Promise((resolve) => {
      if (this.messageQueue.length > 0) {
        const message = this.messageQueue.shift()
        if (message) {
          resolve({ value: message, done: false })
        }
      } else if (!this.connected) {
        resolve({ done: true, value: undefined })
      } else {
        this.waitingResolvers.push(resolve)
      }
    })
  }

  /**
   * Resolve waiting iterators when new messages arrive or connection closes
   */
  private resolveWaitingIterators(done: boolean): void {
    while (this.waitingResolvers.length > 0 && (done || this.messageQueue.length > 0)) {
      const resolver = this.waitingResolvers.shift()
      if (!resolver) continue

      if (done) {
        resolver({ done: true, value: undefined })
      } else if (this.messageQueue.length > 0) {
        const message = this.messageQueue.shift()
        if (message) {
          resolver({ value: message, done: false })
        }
      }
    }
  }
}
