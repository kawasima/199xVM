# 199xVM

## Language

- All PR titles, PR bodies, and commit messages must be written in **English**.

## Git Workflow

- The main integration branch is **`develop`**. All feature branches must be based on `develop` and PRs must target `develop`.
- **`main`** is the release branch only. Never open a PR targeting `main` for feature work.
- Branch naming: `feature/<short-description>` (e.g., `feature/bool-constraints`).
- **ALWAYS** pass `--base develop` when creating a PR — never omit it, as `gh pr create` defaults to `main`:

  ```sh
  gh pr create --base develop --title "..." --body "..."
  ```

- If a PR was accidentally opened against `main`, fix it immediately with `gh pr edit <number> --base develop`.
- **`CLAUDE.md` is excluded from PRs.** Commit changes to `CLAUDE.md` directly on `develop`. Never include it in a feature branch.

## Build Commands

All build tasks are managed via `make`. Key targets:

- `make dev-jars` — download versioned JARs to `web/` via Maven
- `make shim` — compile JDK shim classes → `jdk-shim/bundle.bin`
- `make test-bundle` — compile test classes → `test-classes/bundle.bin`
- `make javac` — compile `web/javac.ts` → `web/javac.js` (esbuild)
- `make wasm` — compile Rust core → `jvm-core/pkg/` (wasm-pack)
- `make all` — dev-jars + shim + javac + wasm (full dev setup)
- `make dist` — assemble `dist/` for deployment
- `make deploy GCS=gs://bucket/path` — upload `dist/` to GCS
- `make test` — run javac compiler tests (`web/javac.test.ts`)
- `make clean` — remove generated artifacts
- `cargo test --package jvm-core` — run Rust integration tests

## Testing

- Integration tests: `jvm-core/tests/integration_test.rs` — uses `include_bytes!` to embed pre-built `.class` bundles. Run `make test-bundle` before `cargo test` if Java sources change.
- Compiler tests: `web/javac.test.ts` — tests for lexer, parser, code generator. Run with `make test`.
- Always run `make test` after modifying `web/javac.ts`.

## JDK Shim Design

- **Target: Java 25 API compatibility.** Shim classes provide the same public API as JDK 25.
- JDK standard library classes are implemented as pure Java shims in `jdk-shim/` (compiled to bytecode).
- To add a new JDK class: create `.java` under `jdk-shim/java/...`, add to `build-shim.sh` entry points if needed, run `make shim`.
- Native stubs (`native_virtual` in `interpreter.rs`) are only for truly native operations (e.g., `String` backed by Rust, `PrintStream`). **Do NOT add native stubs** for classes implementable in Java.

### Shim Implementation Policy

- **JDK 25 source location**: `$JAVA_HOME/lib/src.zip` (find with `/usr/libexec/java_home -v 25`)
  - Extract with: `unzip -p "$JAVA_HOME/lib/src.zip" java.base/java/time/Foo.java` (replace path as needed)

1. **JDK 25ソースをコピーして始める。** `jdk.internal.*`、`sun.*`、nativeメソッドの部分だけ代替実装に置き換える。ゼロから書かない。
2. **JDK元ファイルのヘッダ（copyright / license）を削除・改変しない。** SHIM追加・更新時は、コピー元JDKファイルのヘッダをそのまま保持する。ヘッダ欠落の新規作成は禁止。
3. **String is native-backed**: `NativePayload::JavaString`（Rust String）で管理。JDKのcompact-string (byte[]) パスは使えない。`Integer.toString`、`AbstractStringBuilder`等は独自実装を維持。
4. **削除してよいもの**: `Unsafe`（標準フィールドアクセスに置換）、JDK内部アノテーション (`@IntrinsicCandidate`/`@ForceInline`/`@Stable`/`@ValueBased`)。

## Snippet Guidelines (`web/index.html`)

- **Use compact source files by default**: Write snippets as `void main() { … }` (JEP 463) rather than `public class Foo { public static String run() { … } }`.
- Use `IO.println(…)` for output instead of returning a String.
- Exceptions can be declared: `void main() throws Exception { … }` is valid.
- Only use the explicit class form when the snippet genuinely needs multiple top-level types that cannot be expressed as records/enums alongside `main()`, or when the class name itself is meaningful to the example.

## Web Compiler (`web/javac.ts`)

- Import resolution: `resolveClassName(ctx, name)` converts short class names (e.g., `ArrayList`) to internal JVM names (e.g., `java/util/ArrayList`) using the import map. Always use this when emitting class references.
- Method calls resolve through `resolveMethodCandidateByTypes` (`web/javac/compiler.ts`), following JLS 15.12.2: member methods across the hierarchy (from the source and from `knownMethodsOf`), tried by strict invocation, then loose invocation (boxing), then variable arity, choosing the most specific; an ambiguous call is a compile error. Emit the resolved method's exact descriptor — the VM does not match descriptors loosely.
