// Only deliberately sanitized messages may cross the graph/CLI boundary.
export class SafeModelError extends Error {}
export class InvalidModelJsonError extends SafeModelError {}
export class DeploymentCancelledError extends Error {}
export class TransientBuildInfrastructureError extends Error {}
