/**
 * Which imports of an app file the compiler drops before any of it runs.
 *
 * A file can name a package and still never load it: TypeScript erases every
 * import it can see is used only as a type, so the emitted JavaScript has no
 * `require` or `import` for it left. A check that answers "is this package
 * reachable at run time?" has to know the difference — an upgrade that removes
 * a type nobody loads at run time cannot break the app's runtime, while an
 * upgrade that removes something the app really loads can.
 *
 * The rules here are the ones the compiler applies:
 *
 * - `import type` is dropped, always, whatever the options say.
 * - `import "pkg"` is kept: it has no bindings and may exist for its effects.
 * - any other import statement is dropped when every binding it declares is
 *   either written with a `type` modifier or only ever used in a type position.
 *
 * A file the compiler could not parse is the exception: its imports are all
 * reported as kept, because a file with a syntax error in it is a file whose
 * elision cannot be decided, and "loaded" is the answer that cannot let a
 * breaking upgrade pass as a harmless one.
 *
 * The last rule needs a question this module answers per binding: is this use
 * of the name a value use or a type use? Anything the compiler could keep is
 * reported as kept — the answer a caller needs is "is it loaded?", and the safe
 * answer to a hard case is yes.
 */

import { Node, SyntaxKind, type ImportDeclaration, type SourceFile } from "ts-morph";

/**
 * Kinds that hold types only.
 *
 * Anything written inside one of these is a type use, so a name used only here
 * is a name the compiler can drop. `HeritageClause` is deliberately absent:
 * `class A extends B` names a value that runs, even though an interface's
 * heritage is types.
 */
const TYPE_POSITION_KINDS = new Set<number>([
  SyntaxKind.TypeReference,
  SyntaxKind.TypeQuery,
  SyntaxKind.TypeOperator,
  SyntaxKind.TypeLiteral,
  SyntaxKind.InterfaceDeclaration,
  SyntaxKind.TypeAliasDeclaration,
  SyntaxKind.TypeParameter,
  SyntaxKind.TypePredicate,
  SyntaxKind.IndexedAccessType,
  SyntaxKind.TupleType,
  SyntaxKind.UnionType,
  SyntaxKind.IntersectionType,
  SyntaxKind.ConditionalType,
  SyntaxKind.FunctionType,
  SyntaxKind.ConstructorType,
  SyntaxKind.MappedType,
  SyntaxKind.InferType,
  SyntaxKind.ImportType,
  SyntaxKind.PropertySignature,
  SyntaxKind.MethodSignature,
]);

/** True when `node` is written somewhere that only holds types. */
function writtenInTypePosition(node: Node): boolean {
  for (let current: Node | undefined = node; current !== undefined; current = current.getParent()) {
    if (TYPE_POSITION_KINDS.has(current.getKind())) return true;
    // The whole file is walked by the time this ends, so a name that is only
    // ever used at the top level is a value use.
    if (current.getKind() === SyntaxKind.SourceFile) return false;
  }
  return false;
}

/**
 * True when a use of `name` outside the import declaration is a value use.
 *
 * An import binding counts as a use of nothing: the declaration itself names
 * it, and that is not a load.
 */
function hasValueUse(name: Node, declaration: ImportDeclaration): boolean {
  if (!Node.isReferenceFindable(name)) {
    // A node the compiler cannot find references for: no evidence either way,
    // and the safe answer is that the import stays.
    return true;
  }
  let references: readonly Node[];
  try {
    references = name.findReferencesAsNodes();
  } catch {
    return true;
  }
  return references.some(
    (reference) =>
      reference.getFirstAncestorByKind(SyntaxKind.ImportDeclaration) !== declaration &&
      !writtenInTypePosition(reference),
  );
}

/** True when a file has an error in it, which makes its elision undecided. */
function hasSyntaxError(sourceFile: SourceFile): boolean {
  try {
    return (
      sourceFile
        .getPreEmitDiagnostics()
        // Syntax errors are the 1xxx codes; a type error elsewhere in a file that
        // parses is not a reason to stop deciding which imports are dropped.
        .some((diagnostic) => diagnostic.getCode() >= 1000 && diagnostic.getCode() < 2000)
    );
  } catch {
    return true;
  }
}

/** True when an import declaration emits code at run time. */
function declarationIsKept(declaration: ImportDeclaration): boolean {
  const bindings: Node[] = [];
  const defaultImport = declaration.getDefaultImport();
  if (defaultImport !== undefined) bindings.push(defaultImport);
  const namespaceImport = declaration.getNamespaceImport();
  if (namespaceImport !== undefined) bindings.push(namespaceImport);
  for (const named of declaration.getNamedImports()) bindings.push(named.getNameNode());

  // `import "pkg"` has nothing to erase: it is there for its effects.
  if (bindings.length === 0) return true;
  return !bindings.every((name) => !hasValueUse(name, declaration));
}

/**
 * Line numbers of this file's imports that emit no code.
 *
 * Keyed by line because that is how a caller holding a plain import record —
 * file, line, specifier — asks the question: "the import I just found is on
 * line 7, and line 7 is in here".
 */
export function elidedImportLines(sourceFile: SourceFile): ReadonlySet<number> {
  const elided = new Set<number>();
  if (hasSyntaxError(sourceFile)) return elided;
  for (const declaration of sourceFile.getImportDeclarations()) {
    // `import type` is dropped whatever the compiler options say, and no
    // binding of it has to be looked at: it is a type import by writing.
    if (declaration.isTypeOnly() || !declarationIsKept(declaration)) {
      elided.add(declaration.getStartLineNumber());
    }
  }
  return elided;
}
