/** Pin Preview to its configured sandbox without changing production routing. */
export function stripeConnectionSelection(
  nodeEnvironment: string | undefined,
  developmentConnectionId: string | undefined,
): { connectionId: string } | undefined {
  if (nodeEnvironment === "production") return undefined;
  const connectionId = developmentConnectionId?.trim();
  return connectionId ? { connectionId } : undefined;
}
