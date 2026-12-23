import type {
  Transport as SDKTransport,
  TransportSendOptions,
} from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage, MessageExtraInfo } from '@modelcontextprotocol/sdk/types.js'
import { Transport } from './transport.js'

/**
 * Adapter that bridges our Transport implementation with the SDK's Transport interface
 * This allows our HTTP, WebSocket, and TCP transports to work with the MCP SDK Client
 */
export class SDKTransportAdapter implements SDKTransport {
  private transport: Transport
  private closed = false

  // SDK Transport callbacks
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage, extra?: MessageExtraInfo) => void
  sessionId?: string
  setProtocolVersion?: (version: string) => void

  constructor(transport: Transport) {
    this.transport = transport
    this.transport.on('error', (error) => this.onerror?.(error))
  }

  /**
   * Start the transport and begin processing messages
   * Maps to our connect() method and starts the receive loop
   */
  async start(): Promise<void> {
    // Connect our transport
    await this.transport.connect()

    // Deliver messages in the background until the transport ends
    this.closed = false
    void this.receiveLoop()
  }

  /**
   * Send a JSON-RPC message with optional settings
   * Maps to our send() method
   */
  async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    try {
      // Convert JSONRPCMessage to our MCPMessage format if needed
      await this.transport.send(message as any)

      // Handle resumption token callback if provided
      if (options?.onresumptiontoken && options.resumptionToken) {
        options.onresumptiontoken(options.resumptionToken)
      }
    } catch (error) {
      if (this.onerror) {
        this.onerror(error as Error)
      }
      throw error
    }
  }

  /**
   * Close the transport connection
   * Maps to our disconnect() method
   */
  async close(): Promise<void> {
    try {
      await this.transport.disconnect()
    } finally {
      this.handleClosed()
    }
  }

  /** Tell the SDK, once, that no more messages will arrive. */
  private handleClosed(): void {
    if (this.closed) return
    this.closed = true
    this.onclose?.()
  }

  /**
   * Deliver messages through the onmessage callback. `receive()` completes when the
   * connection is lost for good or closed.
   */
  private async receiveLoop(): Promise<void> {
    try {
      const messages = { [Symbol.asyncIterator]: () => this.transport.receive() }
      for await (const message of messages) {
        if (this.closed) return
        try {
          this.onmessage?.(message as JSONRPCMessage)
        } catch (error) {
          this.onerror?.(error as Error)
        }
      }
    } catch (error) {
      this.onerror?.(error as Error)
    }
    this.handleClosed()
  }

  /**
   * Check if the underlying transport is connected
   */
  isConnected(): boolean {
    return this.transport.isConnected()
  }

  /**
   * Get the underlying transport for debugging
   */
  getUnderlyingTransport(): Transport {
    return this.transport
  }
}

/**
 * Factory function to create an SDK-compatible transport from our transport
 */
export function createSDKTransport(transport: Transport): SDKTransport {
  return new SDKTransportAdapter(transport)
}
