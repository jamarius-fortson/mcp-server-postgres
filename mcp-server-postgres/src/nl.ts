/**
 * The natural-language seam.
 *
 * There is no NL->SQL implementation in this repository, and there cannot be
 * one without a language model. The tool used to return a fixed apologetic
 * string and report success, which made a missing feature look like a working
 * one. It is now an explicit provider interface with no provider registered:
 * calling `nl_query` returns an error that says exactly that.
 *
 * Note where the seam sits. A provider only produces candidate SQL; it never
 * executes it. Whatever it returns is handed to `SqlGateway.runQuery`, so a
 * model-authored statement is validated and tiered exactly like a
 * client-authored one.
 */

export interface NlTranslation {
  sql: string;
  params: unknown[];
  /** Free-form note from the provider, surfaced to the caller. */
  rationale?: string;
}

export interface NlToSqlProvider {
  readonly name: string;
  translate(request: string, context: Record<string, unknown>): Promise<NlTranslation>;
}

export class NlProviderNotConfiguredError extends Error {
  constructor() {
    super(
      "nl_query is not configured: no NL->SQL provider is registered. " +
        "This build ships no language-model integration. Use schema_inspect / " +
        "list_tables / describe_table to resolve names, then call query with SQL."
    );
    this.name = "NlProviderNotConfiguredError";
  }
}

/**
 * Resolve the configured provider.
 *
 * Always `null` in this build. It takes an explicit registration to change
 * that, which keeps "unconfigured" honest instead of hiding behind a stub.
 */
export function resolveNlProvider(
  registry: NlToSqlProvider | null = null
): NlToSqlProvider | null {
  return registry;
}
