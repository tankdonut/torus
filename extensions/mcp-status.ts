/**
 * torus — MCP status helpers, promoted out of the mcp entry so the ui entry
 * renders the connected-server count without importing a manifest entry.
 *
 * The mcp entry imports this module back so its public surface keeps the
 * names its tests address.
 */

/**
 * Connected-and-working count: a registered server counts only once its
 * tools are declared to the model (`mcp__<server>__<tool>` entries in the
 * active set), which happens when its connection is up.
 */
export function connectedServerCount(servers: string[], activeTools: string[]): number {
	let count = 0;
	for (const name of servers) {
		const prefix = `mcp__${name}__`;
		if (activeTools.some((tool) => tool.startsWith(prefix))) count += 1;
	}
	return count;
}

export function mcpStatusText(connected: number, registered: number): string | undefined {
	if (registered <= 0) return undefined;
	if (connected <= 0) return "mcp:0";
	return `mcp:${connected}`;
}
