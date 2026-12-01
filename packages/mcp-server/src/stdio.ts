#!/usr/bin/env node

import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ForgeGatewayError, ForgePersistenceGateway } from 'forge-persistence-gateway'
import { createForgeMcpServer } from './server.js'

function startupMessage(error: unknown): string {
  if (error instanceof ForgeGatewayError) return error.code + ': ' + error.message
  if (error instanceof Error) return error.name + ': ' + error.message
  return 'Unknown startup error'
}

export async function runForgeStdioServer(connectionString: string): Promise<void> {
  const gateway = ForgePersistenceGateway.connect({
    connectionString,
    maxConnections: 10,
    statementTimeoutMs: 15_000,
  })
  let stdio: ReturnType<typeof serveStdio> | undefined
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => closing ??= (async () => {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await stdio?.close().catch(() => undefined)
    await gateway.close().catch(() => undefined)
  })()
  const onSignal = (): void => { void close().finally(() => process.exit(0)) }

  try {
    await gateway.assertReady()
    if (process.stdin.readableEnded || process.stdin.destroyed) {
      await close()
      return
    }
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
    const transport = new StdioServerTransport()
    stdio = serveStdio(() => createForgeMcpServer({ gateway }), { transport })
    const closeSession = transport.onclose
    // Negotiation can discard a server instance while keeping the transport open.
    transport.onclose = () => {
      closeSession?.()
      void close()
    }
    console.error('FORGE MCP Server 0.1 ready on stdio')
  } catch (error) {
    await close()
    throw error
  }
}

function isMainModule(): boolean {
  const entrypoint = process.argv[1]
  if (!entrypoint) return false
  return pathToFileURL(resolve(entrypoint)).href.toLowerCase() === import.meta.url.toLowerCase()
}

if (isMainModule()) {
  const connectionString = process.env.FORGE_DATABASE_URL
  if (!connectionString) {
    console.error('FORGE MCP startup failed: FORGE_DATABASE_URL is required')
    process.exitCode = 1
  } else {
    void runForgeStdioServer(connectionString).catch((error: unknown) => {
      console.error('FORGE MCP startup failed: ' + startupMessage(error))
      process.exitCode = 1
    })
  }
}
