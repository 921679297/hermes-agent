/// <reference types="vite/client" />

// lucide-react 0.577.0 ships a package.json `typings` field pointing at
// dist/lucide-react.d.ts, but that file is absent from the published tarball
// (only cjs/esm/umd JS bundles are present). Without this ambient declaration
// `tsc -b` fails with TS7016 across every page importing the module.
declare module "lucide-react";
