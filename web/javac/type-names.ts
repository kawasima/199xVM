// type-names.ts — Qualified type names (JLS 6.5.5.2).

/**
 * The binary name (JLS 13.1), in internal form, of the qualified type name
 * `name` (`Map.Entry`, `java.util.Map.Entry`): its leftmost name that is a
 * type, then the member types the rest of it names, joined with `$`.
 * `resolveSimple` resolves a simple type name in scope; `isType` tells
 * whether an internal name is a class. Undefined when no prefix of `name`
 * is a type.
 */
export function binaryTypeName(
  name: string,
  resolveSimple: (simpleName: string) => string | undefined,
  isType: (internalName: string) => boolean,
): string | undefined {
  const segments = name.split(".");
  const head = resolveSimple(segments[0]);
  if (head !== undefined) return [head, ...segments.slice(1)].join("$");
  for (let i = 2; i <= segments.length; i++) {
    const prefix = segments.slice(0, i).join("/");
    if (isType(prefix)) return [prefix, ...segments.slice(i)].join("$");
  }
  return undefined;
}

/** The binary name of the canonical name `name`, as an import names a type (JLS 7.5). */
export function importedTypeName(name: string, isType: (internalName: string) => boolean): string {
  return binaryTypeName(name, () => undefined, isType) ?? name.replace(/\./g, "/");
}
