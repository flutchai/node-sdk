/**
 * Pure business logic for AbstractGraphBuilder — no I/O, no DI, no NestJS.
 * Easily testable without mocks.
 */

/**
 * Generate a full graph type string: "companySlug.name::version"
 */
export function generateFullGraphType(
  companySlug: string,
  name: string,
  version: string
): string {
  return `${companySlug}.${name}::${version}`;
}

/**
 * Validate that a version string is valid semver (X.Y.Z).
 */
export function isValidSemver(version: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(version);
}
