const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { mkdtemp, rm, writeFile } = require('node:fs/promises')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { promisify } = require('node:util')
const { buildSchema, graphql } = require('graphql')

const execute = promisify(execFile)
const action = join(__dirname, '../dist/index.js')
const branchSchema = `
  input ProfileInput {
    currentName: String
    oldName: String @deprecated(reason: "Use currentName")
  }
  type Query {
    profile(input: ProfileInput, oldId: ID @deprecated(reason: "Use input")): String
    oldProfile: String
  }
`
const productionSchema = `directive @oneOf on INPUT_OBJECT\n${branchSchema}`

async function runAction(localSDL, remoteSDL, { legacyIntrospection = false } = {}) {
  const schema = buildSchema(remoteSDL)
  const directory = await mkdtemp(join(tmpdir(), 'schema-validation-'))
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) {
      body += chunk
    }

    const { query } = JSON.parse(body)
    const result = legacyIntrospection && query.includes('inputFields(includeDeprecated')
      ? { errors: [{ message: 'Unknown argument "includeDeprecated" on field "__Type.inputFields".' }] }
      : await graphql({ schema, source: query })
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify(result))
  })

  try {
    await writeFile(join(directory, 'schema.graphql'), localSDL)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { stdout } = await execute(process.execPath, [action], {
      cwd: directory,
      env: {
        ...process.env,
        GITHUB_EVENT_PATH: '',
        INPUT_ENDPOINT: `http://127.0.0.1:${server.address().port}/graphql`,
        INPUT_SCHEMA: 'schema.graphql',
        'INPUT_GITHUB-TOKEN': 'test-token',
        'INPUT_WORKING-DIRECTORY': '',
      },
    })
    return stdout
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  }
}

test('reports no breaking changes for deprecated inputs and an omitted built-in @oneOf definition', async () => {
  const output = await runAction(branchSchema, productionSchema)
  assert.match(output, /No breaking changes detected/)
  assert.doesNotMatch(output, /INPUT_FIELD_ADDED|FIELD_ARGUMENT_ADDED|DIRECTIVE_REMOVED/)
})

test('warns when fields or a custom directive are removed or a required input is added', async () => {
  const changedSchema = branchSchema
    .replace('currentName: String', 'currentName: String\n    requiredName: String!')
    .replace('    oldProfile: String', '')
    .replace('    oldName: String @deprecated(reason: "Use currentName")', '')
  const output = await runAction(changedSchema, `directive @custom on FIELD\n${productionSchema}`)
  assert.match(output, /FIELD_REMOVED: Query\.oldProfile/)
  assert.match(output, /INPUT_FIELD_REMOVED: ProfileInput\.oldName/)
  assert.match(output, /INPUT_FIELD_ADDED: ProfileInput\.requiredName/)
  assert.match(output, /DIRECTIVE_REMOVED: @custom/)
  assert.doesNotMatch(output, /DIRECTIVE_REMOVED: @oneOf/)
})

test('warns when a custom directive named oneOf is removed', async () => {
  const output = await runAction(branchSchema, `directive @oneOf on FIELD\n${branchSchema}`)
  assert.match(output, /DIRECTIVE_REMOVED: @oneOf/)
})

test('compares the schema when the endpoint rejects deprecated input introspection', async () => {
  const output = await runAction('type Query { current: String }', 'type Query { current: String }', {
    legacyIntrospection: true,
  })
  assert.match(output, /Retrying with legacy introspection/)
  assert.match(output, /No breaking changes detected/)
})
