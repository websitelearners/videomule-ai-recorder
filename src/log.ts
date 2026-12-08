/**
 * stderr logger.
 *
 * CRITICAL: a stdio MCP server must keep stdout as pure JSON-RPC. Anything
 * written to stdout corrupts the protocol stream. All diagnostics go to stderr.
 */
export function log(message: string): void {
  process.stderr.write(`[vm-bridge] ${message}\n`);
}
