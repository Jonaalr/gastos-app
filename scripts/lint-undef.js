const { ESLint } = require("eslint");
const globals = require("globals");
const fs = require("fs"), path = require("path");
const root = process.cwd();
const files = [];
for (const d of ["js", "js/views", "js/importers", "js/views/import"]) {
  const dir = path.join(root, d);
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) if (f.endsWith(".js")) files.push(path.join(dir, f));
}
// Nombres globales = declaraciones de nivel superior de todos los archivos (los scripts comparten ámbito)
const g = {};
for (const f of files) {
  const src = fs.readFileSync(f, "utf8");
  for (const m of src.matchAll(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|^(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm)) g[m[1] || m[2]] = "writable";
  for (const m of src.matchAll(/root\.([A-Za-z_$][\w$]*)\s*=\s*api/g)) g[m[1]] = "writable";
  for (const m of src.matchAll(/^\s*window\.([A-Za-z_$][\w$]*)\s*=/gm)) g[m[1]] = "writable";
}
(async () => {
  const eslint = new ESLint({
    overrideConfigFile: true,
    overrideConfig: [{
      files: ["**/*.js"],
      languageOptions: { ecmaVersion: 2022, sourceType: "script", globals: { ...globals.browser, ...globals.node, ...g } },
      rules: { "no-undef": "error", "no-unused-vars": "off" },
    }],
  });
  const results = await eslint.lintFiles(files);
  let n = 0;
  for (const r of results) for (const m of r.messages) { n++; console.log(`${path.relative(root, r.filePath)}:${m.line}  ${m.message}`); }
  console.log(n ? `\n${n} problema(s)` : "Sin nombres sin definir");
  process.exit(n ? 1 : 0);
})();
