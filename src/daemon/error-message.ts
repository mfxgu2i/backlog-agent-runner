export class ExplainedError extends Error {}

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
