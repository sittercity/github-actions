import * as core from '@actions/core'
import { GraphQLFileLoader } from '@graphql-tools/graphql-file-loader'
import { Change, diff } from '@graphql-inspector/core'
import { loadSchemaSync } from '@graphql-tools/load'
import { UrlLoader } from '@graphql-tools/url-loader'

import { comment } from './pr'

function loadEndpointSchema(endpoint: string) {
  const options = { loaders: [new UrlLoader()] }
  try {
    return loadSchemaSync(endpoint, { ...options, inputValueDeprecation: true })
  } catch (error) {
    // Older endpoints reject the introspection fields for deprecated inputs.
    const unsupportedInputDeprecation =
      /includeDeprecated|isDeprecated.*__InputValue|deprecationReason.*__InputValue/
    if (!unsupportedInputDeprecation.test((error as Error).message)) {
      throw error
    }
    core.info(
      'Endpoint does not support deprecated input introspection. Retrying with legacy introspection.',
    )
    return loadSchemaSync(endpoint, options)
  }
}

/**
 * Executes the main action. It includes the main business logic and is the
 * primary entry point. It is documented inline.
 */
async function run(): Promise<void> {

  try {
    const workingDirectory = core.getInput('working-directory') || '.';
    const schema_path = core.getInput('schema', {required: true})
    const schema_full_path = `${workingDirectory}/${schema_path}`
    const endpoint_path = core.getInput('endpoint', {required: true})

    const schema = loadSchemaSync(schema_full_path, {
      loaders: [new GraphQLFileLoader()],
    })

    const endpoint = loadEndpointSchema(endpoint_path)
    const oneOf = endpoint.getDirective('oneOf')
    const builtInOneOf =
      oneOf?.locations.length === 1 &&
      oneOf.locations[0] === 'INPUT_OBJECT' &&
      oneOf.args.length === 0 &&
      !oneOf.isRepeatable

    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore
    const changes: Change[] = await diff(endpoint, schema)
    const messages = changes
      .filter(c => c.criticality.level !== 'NON_BREAKING')
      // GraphQL-Ruby omits the built-in definition from SDL when no input uses it.
      .filter(c => !(builtInOneOf && c.type === 'DIRECTIVE_REMOVED' && c.path === '@oneOf'))
      .map(c => `${c.type}: ${c.path}`)

    if (messages.length != 0) {
      let warningMessage = '#### ⚠️ Warning: A breaking change has been made to the graphql schema. Please confirm that no graphql clients still rely on the item being changed.\nHere, is the summary:\n\n - '
      warningMessage += messages.join('\n - ')

      core.setOutput('warning_message', warningMessage);

      await comment(warningMessage, core.getInput('github-token'));

      core.warning(warningMessage);

      return;
    }

    core.info(
      '✅ Great Work! No breaking changes detected in graphql schema.',
    );
  } catch (error) {
    console.log((error as Error).message)
  }
}

run()
