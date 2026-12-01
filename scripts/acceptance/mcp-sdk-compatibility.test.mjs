import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport as LegacyStdio } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Client } from '@modelcontextprotocol/client'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const databaseUrl = process.env.FORGE_MCP_FIXTURE_DATABASE_URL
assert.ok(databaseUrl, 'FORGE_MCP_FIXTURE_DATABASE_URL must point to a disposable database')
const database = new URL(databaseUrl)
assert.equal(database.protocol, 'postgresql:')
assert.equal(database.hostname, '127.0.0.1')
assert.equal(database.username, 'forge_runtime')
assert.equal(database.search, '', 'Connection parameters must not override the fixture destination')
assert.equal(database.hash, '')
assert.ok(Number(database.port) >= 49152)
assert.match(database.pathname, /^\/forge_(test|mcp_fixture)$/)

const identity = { name: 'forge-compatibility-fixture', version: '1.0.0' }

function launchConfig(entrypoint, env = {}) {
  return {
    command: process.execPath,
    args: [fileURLToPath(new URL(`../../packages/${entrypoint}/dist/stdio.js`, import.meta.url))],
    env: { ...getDefaultEnvironment(), FORGE_DATABASE_URL: databaseUrl, ...env },
    stderr: 'pipe',
  }
}

async function connect(t, sdk, entrypoint, env = {}) {
  const config = launchConfig(entrypoint, env)
  const transport = sdk === 'v1' ? new LegacyStdio(config) : new StdioClientTransport(config)
  const client = sdk === 'v1' ? new LegacyClient(identity) : new Client(identity, {
    versionNegotiation: { mode: { pin: '2026-07-28' } },
  })
  t.after(() => client.close())
  await client.connect(transport)
  if (sdk === 'v2') {
    assert.equal(client.getProtocolEra(), 'modern')
    assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28')
  }
  return client
}

async function call(client, name, args = {}, expectedError) {
  const response = await client.callTool({ name, arguments: args })
  assert.equal(Boolean(response.isError), Boolean(expectedError))
  assert.equal(response.content.length, 1)
  assert.equal(response.content[0].type, 'text')
  const body = JSON.parse(response.content[0].text)
  assert.deepEqual(response.structuredContent, body)
  if (expectedError) assert.equal(body.error.code, expectedError)
  else assert.deepEqual(Object.keys(body), ['result'])
  return body.result
}

test('Core and Semantic preserve their contracts under SDK v1 and v2', { timeout: 60_000 }, async (t) => {
  const embedding = Array.from({ length: 1024 }, (_, n) => n === 0 ? 1 : 0)
  let requests = 0
  let providerUnavailable = false
  const provider = createServer((request, response) => {
    requests++
    if (providerUnavailable) {
      request.socket.destroy()
      return
    }
    request.resume()
    request.on('end', () => {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ data: [{ index: 0, embedding }] }))
    })
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  t.after(() => new Promise((resolve) => provider.close(resolve)))

  const projectKey = `mcp-compat-${randomUUID()}`
  const profileKey = projectKey
  const toolLists = new Map()
  let projectId
  for (const sdk of ['v1', 'v2']) {
    await t.test(sdk, async (subtest) => {
      const core = await connect(subtest, sdk, 'mcp-server')
      assert.equal(core.getServerVersion().name, 'forge-mcp-server')
      const { tools } = await core.listTools()
      assert.equal(tools.length, 27)
      toolLists.set(sdk, tools)
      const status = await call(core, 'forge_status')
      assert.equal(status.schemaVersion, '0.1.3')
      assert.match(status.vectorVersion, /^0\.8\./)

      const project = await call(core, 'forge_register_project', { projectKey, name: 'MCP compatibility fixture' })
      if (projectId) assert.equal(project.id, projectId)
      projectId = project.id
      await call(core, 'forge_register_embedding_profile', {
        profileKey, dimensions: embedding.length, provider: 'fixture', model: 'deterministic',
        distanceMetric: 'cosine',
      })

      const semantic = await connect(subtest, sdk, 'semantic-bridge', {
        FORGE_EMBEDDING_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`,
        FORGE_EMBEDDING_MODEL: 'deterministic',
        FORGE_EMBEDDING_DIMENSIONS: String(embedding.length),
        FORGE_EMBEDDING_PROFILE_KEY: profileKey,
        FORGE_EMBEDDING_TIMEOUT_MS: '3000',
      })
      assert.equal(semantic.getServerVersion().name, 'forge-semantic-bridge')
      assert.deepEqual((await semantic.listTools()).tools.map(({ name }) => name), ['forge_search_text'])
      const args = { projectId, query: 'fixture', limit: 3 }
      const before = requests
      providerUnavailable = false
      if (sdk === 'v1') assert.deepEqual(await call(semantic, 'forge_search_text', args), [])
      const memory = await call(core, 'forge_remember', {
        projectId, memoryType: 'observation', content: 'A deterministic compatibility fixture.',
        idempotencyKey: projectKey,
      })
      await call(core, 'forge_put_embedding', {
        projectId, profileKey, sourceKind: 'memory', sourceId: memory.id,
        sourceVersion: memory.version, embedding, idempotencyKey: projectKey,
      })
      const hits = await call(semantic, 'forge_search_text', args)
      assert.deepEqual(hits.map(hit => hit.sourceId), [memory.id])
      providerUnavailable = true
      await call(semantic, 'forge_search_text', args, 'PROVIDER_NETWORK_ERROR')
      assert.ok(requests >= before + 2)
    })
  }
  // Both protocol eras expose the same tool names and hints.
  const contract = tools => tools.map(({ name, annotations }) => ({ name, annotations }))
  assert.deepEqual(contract(toolLists.get('v2')), contract(toolLists.get('v1')))
})

test('both MCP processes exit cleanly when stdin closes before handshake', { timeout: 15_000 }, async (t) => {
  for (const entrypoint of ['mcp-server', 'semantic-bridge']) {
    const config = launchConfig(entrypoint, {
      FORGE_EMBEDDING_BASE_URL: 'http://127.0.0.1:1/v1',
      FORGE_EMBEDDING_MODEL: 'unused',
      FORGE_EMBEDDING_DIMENSIONS: '1024',
      FORGE_EMBEDDING_PROFILE_KEY: 'unused',
    })
    const child = spawn(config.command, config.args, { env: config.env, stdio: 'pipe' })
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill() })
    let stdout = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.resume()
    child.stdin.end()
    assert.deepEqual(await once(child, 'close'), [0, null], entrypoint)
    assert.equal(stdout, '', entrypoint)
  }
})
