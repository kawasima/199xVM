/**
 * Access control (JLS 6.6) and membership (JLS 8.2), as binary class names
 * and declared access give them; the scope and the compiler both ask.
 */

/** The package of binary class name `cls`, with a trailing slash: "java/util/" for "java/util/List", "" in the unnamed package. */
export const packageOf = (cls: string) => cls.slice(0, cls.lastIndexOf("/") + 1);

/**
 * Whether a member with access `access` that class `owner` declares is
 * accessible in an import declaration of the compilation unit of class
 * `unitClass` (JLS 6.6.1, 7.5): outside every class body, so a private
 * member is not, nor a protected or package one outside its package. An
 * import imports only such members (JLS 7.5.2, 7.5.3, 7.5.4).
 */
export function importable(owner: string, access: number, unitClass: string): boolean {
  return access === 3 || access !== 0 && packageOf(owner) === packageOf(unitClass);
}

/**
 * The static members named `name` the static imports `imports` import
 * (JLS 7.5.3, 7.5.4): with `single`, those of the single-static-imports of
 * the name, else those of the static-imports-on-demand. `members` gives the
 * importable static members so named of a class, and `key` tells members
 * apart, so that two imports of one member import it once. One kind of
 * import shadows the other (JLS 6.4.1); within one, every member any of
 * them imports is a candidate, so that more than one is an ambiguity, not
 * the first in the order the imports are written.
 */
export function staticallyImported<M>(imports: readonly { owner: string; name?: string }[], name: string, single: boolean,
  members: (owner: string) => M[], key: (m: M) => string): M[] {
  const found = new Map<string, M>();
  for (const i of imports) {
    if (single ? i.name !== name : i.name !== undefined) continue;
    for (const m of members(i.owner)) if (!found.has(key(m))) found.set(key(m), m);
  }
  return [...found.values()];
}

/** The access a member is declared with (JLS 6.6.1): private, package, protected or public, from 0 to 3; a member of an interface is public unless private. */
export function accessOf(m: { isPrivate?: boolean; isProtected?: boolean; isPublic?: boolean }, ofInterface: boolean): number {
  return m.isPrivate ? 0 : ofInterface || m.isPublic ? 3 : m.isProtected ? 2 : 1;
}

/**
 * Whether a member that class `owner` declares with access `access` is a
 * member of its subtype `cls` (JLS 8.2, 8.3, 8.4.8, 8.5). A class inherits
 * the members of its direct superclass and superinterfaces, so membership
 * holds at each step from `owner` down to `cls`, not between the two ends: a
 * private member is not inherited, and one with package access only while
 * each class on the way is in `owner`'s package, which is the superclass
 * chain, as an interface has no member with package access (javac's
 * `Symbol.isInheritedIn`). `superclassOf` gives a class's direct superclass.
 */
export function isInherited(owner: string, access: number, cls: string, superclassOf: (c: string) => string | undefined): boolean {
  if (owner === cls || access >= 2) return true;
  if (access === 0) return false;
  let c: string | undefined = cls;
  while (c && c !== owner && packageOf(c) === packageOf(owner)) c = superclassOf(c);
  return c === owner;
}

/**
 * The members named `name` of class or interface `cls` of one kind, fields
 * or member types (JLS 8.3, 8.5, 9.3, 9.5): the one `cls` declares, which
 * hides those of its supertypes, else those it inherits from its direct
 * supertypes (isInherited), each once however many paths it is inherited
 * on. More than one is an ambiguous name; none, where a supertype declares
 * one, a member that is not inherited. `declared` gives the member a class
 * declares, `supertypes` a class's direct supertypes.
 */
export function membersNamed<M extends { owner: string; access: number }>(
  cls: string,
  declared: (c: string) => M | undefined,
  supertypes: (c: string) => string[],
  superclassOf: (c: string) => string | undefined,
): M[] {
  const known = new Map<string, M[]>();
  const of = (c: string): M[] => {
    let ms = known.get(c);
    if (ms) return ms;
    known.set(c, []);
    const own = declared(c);
    if (own) ms = [own];
    else {
      const byOwner = new Map<string, M>();
      for (const s of supertypes(c)) for (const m of of(s)) if (isInherited(m.owner, m.access, c, superclassOf)) byOwner.set(m.owner, m);
      ms = [...byOwner.values()];
    }
    known.set(c, ms);
    return ms;
  };
  return of(cls);
}

/**
 * Whether a method of class `cls` may override one that class `owner`
 * declares with access `access` (JLS 8.4.8.1): one that is not private, and
 * with package access only from `owner`'s package. Unlike membership, this
 * asks of the two classes alone: a method with package access is overridden
 * from its package even across a class of another package, which does not
 * inherit it.
 */
export function mayOverride(owner: string, access: number, cls: string): boolean {
  return access !== 0 && (access !== 1 || packageOf(owner) === packageOf(cls));
}
