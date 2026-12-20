/**
 * Access control (JLS 6.6) and membership (JLS 8.2), as binary class names
 * and declared access give them; the scope and the compiler both ask.
 */

/** The package of binary class name `cls`, with a trailing slash: "java/util/" for "java/util/List", "" in the unnamed package. */
export const packageOf = (cls: string) => cls.slice(0, cls.lastIndexOf("/") + 1);

/** The access a member is declared with (JLS 6.6.1): private, package, protected or public, from 0 to 3; a member of an interface is public unless private. */
export function accessOf(m: { isPrivate?: boolean; isProtected?: boolean; isPublic?: boolean }, ofInterface: boolean): number {
  return m.isPrivate ? 0 : ofInterface || m.isPublic ? 3 : m.isProtected ? 2 : 1;
}

/**
 * Whether a member that class `owner` declares with access `access` is a
 * member of its subclass `cls` (JLS 8.2, 8.3, 8.4.8, 8.5): a private one is
 * not inherited, nor one with package access in another package.
 */
export function isInherited(owner: string, access: number, cls: string): boolean {
  return owner === cls || access !== 0 && (access !== 1 || packageOf(owner) === packageOf(cls));
}
