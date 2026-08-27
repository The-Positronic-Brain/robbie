/**
 * @robbie/domain — pure domain logic.
 *
 * Spec §5.2: this layer imports no Fastify, no PostgreSQL driver, no model SDK. The ESLint
 * config enforces that with no-restricted-imports, so the boundary fails the build rather
 * than eroding one convenient import at a time.
 */
export { canonicalize, hashPayload, hashContent } from './hashing.js';
export { backoffDelayMs, isDeadLettered, type BackoffOptions } from './backoff.js';
export { segmentText, type Segment, type SegmentOptions } from './segmentation.js';
export {
  permissionLevel,
  spaceRoleLevel,
  spaceRoleSatisfies,
  organizationRoleGrantsSpaceAccess,
  type SpaceRole,
  type OrganizationRole,
  type PermissionVerb,
} from './permissions.js';
