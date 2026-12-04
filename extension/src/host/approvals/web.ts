// Which tools reach an MCP server: the ones Fieldbook's guard asks about before each call (shared/dsh-plugins/
// fieldbook-guard.mjs, whose own isMcpTool this is the same as; a unit test keeps the two the same).

/** An MCP tool (`mcp__<server>__<tool>`), or one of dsh's MCP resource tools. */
export function isMcpTool(tool: string): boolean {
  return tool.startsWith('mcp__') || tool === 'list_mcp_resources' || tool === 'list_mcp_resource_templates' || tool === 'read_mcp_resource'
}
