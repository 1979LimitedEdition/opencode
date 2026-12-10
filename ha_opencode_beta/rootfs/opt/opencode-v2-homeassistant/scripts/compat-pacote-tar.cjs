// Pacote 21 uses Node streams; patched tar 8 uses web streams/async iterables.
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "../node_modules");
function version(name) {
  return JSON.parse(fs.readFileSync(path.join(root, name, "package.json"), "utf8")).version;
}
if (version("pacote") !== "21.5.1" || version("tar") !== "8.1.7") {
  throw new Error("Review pacote/tar compatibility for the new dependency pin");
}
const extract = `  #extract (dest, tarball) {
    const extractor = tar.x(this.#tarxOptions({ cwd: dest }))
    const p = new Promise((resolve, reject) => {
      extractor.on('end', () => {
        resolve({
          resolved: this.resolved,
          integrity: this.integrity && String(this.integrity),
          from: this.from,
        })
      })

      extractor.on('error', er => {
        log.warn('tar', er.message)
        log.silly('tar', er)
        reject(er)
      })

      tarball.on('error', er => reject(er))
    })

    tarball.pipe(extractor)
    return p
  }`;
const adapted = `  async #extract (dest, tarball) {
    try {
      await tar.x({ ...this.#tarxOptions({ cwd: dest }), input: tarball })
    } catch (er) {
      log.warn('tar', er.message)
      log.silly('tar', er)
      throw er
    }
    return {
      resolved: this.resolved,
      integrity: this.integrity && String(this.integrity),
      from: this.from,
    }
  }`;
const edits = [
  ["dir.js", ".then(files => tar.c(tarCreateOptions(this.package), files)",
    ".then(files => require('node:stream').Readable.fromWeb(tar.c(tarCreateOptions(this.package), files))"],
  ["fetcher.js", extract, adapted],
];
const candidates = edits.map(([file, before, after]) => {
  const target = path.join(root, "pacote/lib", file);
  const source = fs.readFileSync(target, "utf8");
  if (source.split(before).length !== 2) throw new Error(`Unexpected pacote source: ${file}`);
  return [target, source.replace(before, after)];
});
for (const [target, contents] of candidates) fs.writeFileSync(target, contents);
