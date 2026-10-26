/**
 * Permission requests. The executor asks before anything sensitive; the VS
 * Code side implements this with a modal + panel prompt, MCP returns deny.
 */
export interface PermissionRequest {
  reason: string;
  domain: string;
  kind: 'sensitive-field' | 'high-stakes-click' | 'explicit';
  url?: string;
}

export type PermissionDecision = 'allow' | 'always' | 'deny';

export interface PermissionPort {
  confirm(req: PermissionRequest): Promise<PermissionDecision>;
}
