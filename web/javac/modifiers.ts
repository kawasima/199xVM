/**
 * The modifiers each kind of declaration may have, as the productions of the
 * JLS give them, those it has without their being written, and the ones no
 * declaration may have together. A declaration's context may forbid more of
 * them (`forbidden`), such as `static` at top level (JLS 7.6) or `private`
 * in an interface (JLS 9.5).
 *
 * Which modifiers may be written is a rule on what is written; which may not
 * go together is a rule on what the declaration is, so it is checked on the
 * written ones with the implicit ones: an interface method without a body
 * is abstract whether or not `abstract` is written, and so not strictfp.
 */

export type Modifier = "public" | "protected" | "private" | "static" | "final" | "abstract" | "default" | "sealed"
  | "non-sealed" | "synchronized" | "volatile" | "transient" | "native" | "strictfp";

/** What a set of modifiers is written on. */
export type ModifierSite =
  | "class" | "enum" | "record" | "interface" | "annotation"
  | "field" | "constant" | "method" | "interfaceMethod" | "element" | "constructor" | "enumConstructor"
  | "variable";

const ACCESS: readonly Modifier[] = ["public", "protected", "private"];

const ALLOWED: Record<ModifierSite, readonly Modifier[]> = {
  // ClassModifier (JLS 8.1.1); an enum is final or sealed by its constants, and a record final (JLS 8.9, 8.10).
  class: [...ACCESS, "abstract", "static", "final", "sealed", "non-sealed", "strictfp"],
  enum: [...ACCESS, "static", "strictfp"],
  record: [...ACCESS, "static", "final", "strictfp"],
  // InterfaceModifier (JLS 9.1.1); an annotation interface is neither sealed nor non-sealed (JLS 9.6).
  interface: [...ACCESS, "abstract", "static", "sealed", "non-sealed", "strictfp"],
  annotation: [...ACCESS, "abstract", "static", "strictfp"],
  // FieldModifier (JLS 8.3.1), ConstantModifier (JLS 9.3).
  field: [...ACCESS, "static", "final", "transient", "volatile"],
  constant: ["public", "static", "final"],
  // MethodModifier (JLS 8.4.3), InterfaceMethodModifier (JLS 9.4), AnnotationInterfaceElementModifier (JLS 9.6.1).
  method: [...ACCESS, "abstract", "static", "final", "synchronized", "native", "strictfp"],
  interfaceMethod: ["public", "private", "abstract", "default", "static", "strictfp"],
  element: ["public", "abstract"],
  // ConstructorModifier (JLS 8.8.3); the constructor of an enum is private (JLS 8.9.2).
  constructor: [...ACCESS],
  enumConstructor: ["private"],
  // VariableModifier (JLS 8.4.1, 14.4, 14.14.2, 14.20, 14.30.1, 15.27.1).
  variable: ["final"],
};

/** The pairs of modifiers a declaration may not have both of (JLS 8.1.1.1, 8.1.1.2, 8.3.1.4, 8.4.3.1, 8.4.3.4, 9.1.1.4, 9.4). */
const EXCLUSIVE: readonly (readonly [Modifier, Modifier, readonly ModifierSite[]])[] = [
  ["public", "protected", []], ["public", "private", []], ["protected", "private", []],
  ["abstract", "final", ["class"]],
  ["final", "sealed", ["class"]], ["final", "non-sealed", ["class"]], ["sealed", "non-sealed", ["class", "interface"]],
  ["final", "volatile", ["field"]],
  ...(["private", "static", "final", "native", "strictfp", "synchronized"] as const)
    .map(m => ["abstract", m, ["method"]] as const),
  ["native", "strictfp", ["method"]],
  ...(["default", "static", "private", "strictfp"] as const).map(m => ["abstract", m, ["interfaceMethod"]] as const),
  ["static", "default", ["interfaceMethod"]], ["private", "default", ["interfaceMethod"]],
];

/**
 * The modifiers a declaration of each site has without their being written,
 * given the written ones: an interface method is public unless private,
 * and abstract unless default, static or private (JLS 9.4); an annotation
 * interface element is public and abstract (JLS 9.6.1); an interface field
 * public, static and final (JLS 9.3).
 */
const IMPLICIT = new Map<ModifierSite, (mods: ReadonlySet<Modifier>) => readonly Modifier[]>([
  ["interfaceMethod", mods => [
    ...mods.has("private") ? [] : ["public" as const],
    ...mods.has("default") || mods.has("static") || mods.has("private") ? [] : ["abstract" as const],
  ]],
  ["element", () => ["public", "abstract"]],
  ["constant", () => ["public", "static", "final"]],
]);

/** The pairs of `EXCLUSIVE` for each site, found once: every parameter and local variable is checked. */
const EXCLUSIVE_AT = {} as Record<ModifierSite, (typeof EXCLUSIVE)[number][]>;
for (const site of Object.keys(ALLOWED) as ModifierSite[]) {
  EXCLUSIVE_AT[site] = EXCLUSIVE.filter(([, , sites]) => sites.length === 0 || sites.includes(site));
}

/**
 * Reject the modifiers of `mods` that a declaration of `site` may not have,
 * or that its context forbids (`forbidden`), and the pairs it may not have
 * both of: both written, as javac says it, or one written and the other
 * implicit, which rejects the written one.
 */
export function checkModifiers(mods: ReadonlySet<Modifier>, site: ModifierSite, forbidden: readonly Modifier[] = []): void {
  if (mods.size === 0) return;
  const allowed = ALLOWED[site];
  for (const m of mods) {
    if (!allowed.includes(m) || forbidden.includes(m)) throw new Error(`modifier ${m} not allowed here`);
  }
  const implicit = IMPLICIT.get(site)?.(mods) ?? [];
  if (mods.size === 1 && implicit.length === 0) return;
  for (const [a, b] of EXCLUSIVE_AT[site]) {
    if (mods.has(a) && mods.has(b)) throw new Error(`illegal combination of modifiers: ${a} and ${b}`);
    if (mods.has(a) && implicit.includes(b)) throw new Error(`modifier ${a} not allowed here`);
    if (mods.has(b) && implicit.includes(a)) throw new Error(`modifier ${b} not allowed here`);
  }
}
